import { release as osRelease, type as osType } from 'node:os';
import { APPLICATION_MCP_PATH } from './application/agentMcp.ts';
import { leadResourceSnapshot } from './projectLeadResources.ts';
import { shellActivity } from './shellActivity.ts';
import { TeamWorkspace } from './remote/phone/workspace.ts';
import { recoveryBindingSchema } from './runRecovery.ts';
import { intakeLaunchSchema } from './projectIntakePlan.ts';
import { ProjectIntakeVoice } from './projectIntakeVoice.ts';
import { intakeTurn, type IntakeCreate } from './projectIntake.ts';
import { projectOverview } from './projectOverview.ts';
import { LiveVoiceChat } from './liveVoiceChat.ts';
import { LiveVoice } from './liveVoice.ts';
import { EXPERT_MCP_PATH } from './workflow/expertMcp.ts';
import { DYNAMIC_CONFIG_MCP_PATH } from './workflow/dynamicConfigMcp.ts';
import { PHASE_RESULT_MCP_PATH } from './workflow/resultMcp.ts';
import { SCHEDULED_TASK_MCP_PATH } from './scheduledTaskAgentMcp.ts';
import { WORK_STATUS_MCP_PATH } from './workStatusAgentMcp.ts';
import { dynamicUpdateSchema, dynamicResetSchema } from './workflow/dynamic.ts';
import { ALLOWANCE_IDS } from './workflow/allowances.ts';
import { CATALOG_MCP_PATH } from './catalog/agentMcp.ts';
import { randomUUID } from 'node:crypto';
import { repositorySourceSchema } from './knowledgeTools.ts';
import { moodboardRoutes } from './moodboard/http.ts';
import { addCatalogRoutes } from './catalog/http.ts';
import { addBoardDecisionRoutes } from './http/boardDecisionRoutes.ts';
import { addIntakeAndVoiceRoutes } from './http/intakeAndVoiceRoutes.ts';
/**
 * Localhost HTTP API and SSE event stream (ENGINEERING.md "Proposed API surface").
 *
 * Security (ENGINEERING.md "Security invariants"):
 * - listens on 127.0.0.1 only;
 * - Host must be 127.0.0.1:<port> or localhost:<port> (DNS-rebinding defence);
 * - a present Origin must be the server itself or an explicitly allowed UI origin;
 * - every /api route except GET /api/health needs `Authorization: Bearer <token>`; tokens are
 *   never accepted in URLs, so the UI reads the event stream with fetch(), not EventSource;
 * - request bodies are JSON only and at most 1 MiB, except an attachment upload: the file's own
 *   bytes, at most 25 MiB (POST /api/projects/:projectId/attachments).
 *
 * The one exception is POST /hooks/sentry/:projectId: Sentry (through a tunnel or proxy) cannot
 * send the API token or a local Host header, so that route is authenticated only by the
 * webhook's HMAC signature. It returns no project data and has no ambient authority.
 *
 * Mutations accept an `Idempotency-Key` header: a retried request with the same key and body
 * gets the original response, a different body with the same key is rejected. A route whose body
 * can hold secrets (an MCP server's install, preview, README fill) ignores the header, so neither a
 * hash of that body nor its answer is kept.
 *
 * The event stream carries a project's events. Of the events that belong to no project it carries
 * only those in GLOBAL_STREAM_EVENTS, to every client.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { allowDeviceRequest, allowRemoteRequest, markRemoteRequest } from './remote/scope.ts';
import { serveCatalogStatusBridge } from './catalog/bridge.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { getLocale, m } from '@orqestria/i18n';
import { adapters, MCP_DESCRIPTION_MAX_LENGTH, MCP_SERVER_NAME, type ProviderId } from '@orqestria/providers';
import { tokenMatches, loadOrCreateToken } from './auth.ts';
import { settingsProposalAcknowledgementSchema } from './workflow/settingsProposal.ts';
import { checkAgentEffort } from './agentEffort.ts';
import { agentRoleKinds, patched, type Agent } from './agents.ts';
import { ROLE_KINDS } from './workflow/templates.ts';
import type { Context7View } from './context7.ts';
import { unaskedSyncAllowed } from './context7Startup.ts';
import { now, transaction } from './db.ts';
import { seedDefaultTeam } from './defaultTeam.ts';
import { defaultFallbackEngines, type Engine } from './engines.ts';
import { DomainError } from './errors.ts';
import { MAX_KEY_VALUE } from './projectKeys.ts';
import { folderAccessError, PRIVACY_SETTINGS_URL } from './folderAccess.ts';
import { currentLocale, withRequestLocale } from './locale.ts';
import type { StoredEvent } from './events.ts';
import { boardSnapshot, dashboard, projectStats } from './board.ts';
import { projectWorkItemLinks } from './workItemLinks.ts';
import { codeStats } from './codeStats.ts';
import { DOC_TYPES, type DocType } from './knowledge.ts';
import { checkConsistency } from './knowledgeConsistency.ts';
import { buildKnowledgeGraph } from './knowledgeGraph.ts';
import { answerLimit } from './learning/knownLimits.ts';
import { listFolders } from './fsBrowse.ts';
import { MAX_GRAPH_TIPS } from './gitView.ts';
import { gitHostingRoutes } from './gitHostingHttp.ts';
import { SearchService } from './search.ts';
import { projectBranches } from './projects.ts';
import { AUTONOMY, HUB_TASK_DEFAULTS, HUB_TASK_LIMITS, WORK_MODES } from './chatTasks.ts';
import { MAX_ATTACHMENT_BYTES, MAX_MESSAGE_ATTACHMENTS } from './attachments.ts';
import { MAX_AVATAR_BYTES } from './avatars.ts';
import { SECURITY_MODES } from './security.ts';
import { SENTRY_MODES } from './sentry.ts';
import { ERROR_ENVIRONMENTS, ERROR_LEVELS, ERROR_MODES } from './errorTracking.ts';
import { INTERNAL_SETTINGS } from './settings.ts';
import { previewInstall } from './mcpInstall.ts';
import { inspectMcpPresets, checkUnityEditor, prepareSupabaseMcp } from './mcpPresets.ts';
import { inFreshFolder } from './mcpReadme.ts';
import { NATIVE_SKILL_CONTROL } from './skills.ts';
import type { Runtime } from './runtime.ts';
import { cliReadiness } from './providerHealth.ts';
import type { CreateProjectInput } from './setupProject.ts';
import { SETUP_ORDER, type SetupProviderId } from './setupInstall.ts';
import { PRIORITIES, REVIEW_STRICTNESS, STATES, WEIGHTS, WORK_ITEM_TYPES } from './workItems.ts';
import { acceptanceChecksSchema, evidenceGaps } from './workflow/evidence.ts';
import { agentIdentity } from './workflow/prompts.ts';
import { KNOWLEDGE_SOURCES, LIMITS, MODES, WRITES_CODE, type WorkflowInput } from './workflow/steps.ts';
import { ExternalAgents } from './externalAgents.ts';
import { handleInternalMcpRequest } from './internalMcp.ts';
import { publishRoutes } from './publish/http.ts';
import { projectStatusRoutes } from './projectStatus/http.ts';
import { SSH_MCP_PATH } from './publish/ssh/agent.ts';
import { goLiveRoutes } from './golive/http.ts';
import { roadmapRoutes } from './roadmap/http.ts';
import { projectReviewRoutes } from './projectReview/http.ts';
import { handleImagesMcp, IMAGES_MCP_PATH } from './images/mcpServer.ts';
import { handleMediaMcp } from './media/mcpServer.ts';
import { MEDIA_MCP_PATH } from './media/tools.ts';
import { handleDocumentsMcp } from './documents/mcpServer.ts';
import { DOCUMENTS_MCP_PATH } from './documents/tools.ts';
import { BROWSER_MCP_PATH } from './browser/mcpServer.ts';
import { DBHUB_MCP_PATH } from './dbhub.ts';
import { ROADMAP_MCP_PATH } from './roadmap/agentMcp.ts';
import { PUBLISH_MCP_PATH } from './publish/agentTools.ts';
import { runtimeVersion } from './version.ts';
import { BRIEF_TEXT_MAX } from './textLimits.ts';

function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Whether two Context7 views hold the same choices of the person: the switch, the ticks, and whether a key is set. */
function sameContext7Choices(a: Context7View, b: Context7View): boolean {
  return a.enabled === b.enabled && a.hasApiKey === b.hasApiKey && (Object.keys(adapters) as ProviderId[]).every((provider) => a.providers[provider] === b.providers[provider]);
}

const MAX_BODY = 1024 * 1024;
/** The most commits a graph page may skip: git reads `--skip` as an int. */
const MAX_SKIP = 2 ** 31 - 1;
const HEARTBEAT_MS = 15_000;
/**
 * Events without a project that the event stream still sends to a client that follows one project:
 * a changed workflow, and a notice of no project (an agent CLI's, cliUpdate/service.ts).
 */
const GLOBAL_STREAM_EVENTS = new Set(['workflow.changed', 'notice.posted']);

export interface HttpOptions {
  token: string;
  /** Extra browser origins allowed to call the API, e.g. the UI dev server. */
  allowedOrigins?: string[];
  /** Explicit loopback website origins for catalog bridge integration tests only. */
  catalogStatusTestOrigins?: string[];
  /** Built UI (packages/ui/dist). The app page gets the token injected; nothing else is dynamic. */
  uiDir?: string;
  /** The data folder taken for Orqestria's default one (unaskedSyncAllowed); tests give their own. */
  defaultHome?: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
};

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'", // Local PDF image decoders; JavaScript eval remains forbidden.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://orqestria.com/catalog/assets/",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

async function serveStatic(res: ServerResponse, uiDir: string, pathname: string, token: string): Promise<boolean> {
  const { readFile } = await import('node:fs/promises');
  const { extname, join, normalize, relative } = await import('node:path');
  const isApp = pathname === '/' || pathname === '/app' || pathname === '/app/';
  const target = isApp ? 'app/index.html' : pathname.endsWith('/') ? `${pathname}index.html` : pathname;
  const file = normalize(join(uiDir, decodeURIComponent(target)));
  const rel = relative(uiDir, file);
  if (rel.startsWith('..') || rel.includes(`..${'/'}`)) return false;
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    return false;
  }
  const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers: Record<string, string> = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (type.startsWith('text/html')) {
    headers['Content-Security-Policy'] = APP_CSP;
    headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    headers['Cache-Control'] = 'no-store';
    const html = content.toString('utf8').replace('%ORQESTRIA_TOKEN%', isApp ? token : '');
    res.writeHead(200, headers).end(html);
    return true;
  }
  headers['Cache-Control'] = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, headers).end(content);
  return true;
}

export interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  actor: string;
  idempotencyKey: string | undefined;
}

export type Handler = (ctx: Context) => Promise<unknown> | unknown;

interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
  stream?: boolean;
  /** The handler reads the request body itself (a file upload), so it is not parsed as JSON. */
  raw?: boolean;
  /** The body can hold secrets: an `Idempotency-Key` is ignored, so neither a hash of the body nor the answer is kept. */
  noIdempotency?: boolean;
  status?: number;
}

export const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/);
const persona = z.object({
  liveVoice: z.enum(['juniper', 'cove']).optional(),
  expertise: z.string().max(2000).optional(),
  toneOfVoice: z.string().max(2000).optional(),
  thinkingDna: z.string().max(4000).optional(),
  primaryObjective: z.string().max(2000).optional(),
  successCriteria: z.string().max(2000).optional(),
  mustDo: z.string().max(4000).optional(),
  mustNotDo: z.string().max(4000).optional(),
}).strict();
const provider = z.enum(['claude-code', 'codex', 'antigravity']);
// An argv value for the CLI's --model: no leading dash, so it can never read as a flag.
const modelArg = z.string().trim().min(1).max(120).regex(/^[\w.:\/@[\]][\w.:\/@[\]-]*$/);
// A workflow key: a built-in's ('small') or a custom one's ('wf_1a2b3c4d').
const workflowKey = z.string().min(1).max(60);
const mcpInstruction = z.string().trim().min(1).max(2000);
/** A text of an MCP server spec; validateSpec checks what it may hold. */
const mcpText = z.string().max(2000);
/** At most 50 headers, environment variables or arguments. */
const MCP_MAX_ROWS = 50;
const mcpSpec = z.object({
  name: mcpText,
  description: z.string().max(MCP_DESCRIPTION_MAX_LENGTH).optional(),
  kind: z.enum(['remote', 'local']),
  url: mcpText.optional(),
  headers: z.array(z.object({ name: mcpText, value: mcpText }).strict()).max(MCP_MAX_ROWS).optional(),
  command: mcpText.optional(),
  args: z.array(z.object({ value: mcpText, secret: z.boolean().optional() }).strict()).max(MCP_MAX_ROWS).optional(),
  env: z.array(z.object({ name: mcpText, value: mcpText }).strict()).max(MCP_MAX_ROWS).optional(),
  claudeScope: z.enum(['user', 'local']).optional(),
}).strict();
/** The CLIs to install into (or preview for), each once. */
const mcpProviders = z.array(provider).min(1).max(3).refine((chosen) => new Set(chosen).size === chosen.length);
/** What the person types to fill the form: a name or a link. */
const mcpLookup = z.string().trim().min(1).max(500);
/** One engine an agent falls back to (engines.ts); its effort is checked against its CLI and model (checkAgentEffort). */
const agentEngine = z.object({
  provider,
  model: z.string().max(120).nullable(),
  effort: z.string().regex(/^[a-z]{1,20}$/).nullable(),
}).strict();
const agentFields = {
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(120),
  // The kinds of work it covers (workflow/templates.ts ROLE_KINDS); null takes the shipped role's.
  roleKinds: z.array(z.enum(ROLE_KINDS)).max(ROLE_KINDS.length).nullable().optional(),
  persona: persona.optional(),
  avatarUrl: z.string().max(500).nullable().optional(),
  provider,
  preferredModel: z.string().max(120).nullable().optional(),
  modelSelection: z.enum(['auto', 'light', 'balanced', 'strong', 'manual']).nullable().optional(),
  fallbackModels: z.array(z.string().max(120)).max(10).optional(),
  fallbackEngines: z.array(agentEngine).max(4).optional(),
  // A level its CLI and preferred model take (checkAgentEffort); null leaves it to the CLI.
  preferredEffort: z.string().regex(/^[a-z]{1,20}$/).nullable().optional(),
  active: z.boolean().optional(),
};

/**
 * A number a person typed into a workflow: any whole number within sanity bounds. The ranges of
 * `LIMITS` are checked by the workflow validation, which answers each miss with a sentence naming
 * the step (`out_of_range`) instead of an error about the request.
 */
const workflowNumber = z.number().int().min(0).max(1000);

/**
 * One step of a workflow (`StepSettings`). The step type and the ranges are checked by the store,
 * which answers with problems a person can read; this only refuses what is not a step at all.
 */
const stepSchema = z.object({
  type: z.string().min(1).max(40),
  lead: id.nullable().optional(),
  reviewerIds: z.array(id).max(LIMITS.reviewerCount[1]).optional(),
  reviewerCount: workflowNumber.optional(),
  reviewerModes: z.array(z.enum(MODES)).max(LIMITS.reviewerCount[1]).optional(),
  level: z.enum(['default', 'light', 'balanced', 'strong']).optional(),
  model: modelArg.nullable().optional(),
  // Longer than the limit that validation reports, so that the sentence can say how long it is.
  instructions: z.string().max(20_000).optional(),
  tdd: z.boolean().optional(),
  skillIds: z.array(id).max(20).optional(),
  reads: z.array(z.enum(KNOWLEDGE_SOURCES)).max(KNOWLEDGE_SOURCES.length).optional(),
  gate: z.boolean().optional(),
  revisionRounds: workflowNumber.nullable().optional(),
  boardState: z.enum(['running', 'validating']).optional(),
  goal: z.string().max(1000).optional(),
  deliverable: z.string().max(1000).optional(),
  rubric: z.array(z.string().max(500)).max(20).optional(),
  tests: z.object({
    scope: z.enum(['all', 'affected']).optional(),
    // 'latest', or a step type the store checks.
    onFail: z.string().min(1).max(40).optional(),
    fixAttempts: workflowNumber.nullable().optional(),
  }).strict().optional(),
  review: z.object({
    handOn: z.boolean().optional(),
    flagOutdated: z.boolean().optional(),
    onContradiction: z.enum(['ask', 'note']).optional(),
  }).strict().optional(),
  update: z.object({
    rewrite: z.boolean().optional(),
    revalidate: z.boolean().optional(),
    propose: z.boolean().optional(),
  }).strict().optional(),
}).strict();
const workflowFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  defaultFor: z.array(z.enum(WORK_ITEM_TYPES)).max(WORK_ITEM_TYPES.length),
  steps: z.array(stepSchema).max(20),
  automatic: z.object({ merge_resolution: stepSchema.optional(), preview: stepSchema.optional() }).strict().optional(),
  layout: z.record(z.string().min(1).max(40), z.object({ x: z.number().min(-100_000).max(100_000), y: z.number().min(-100_000).max(100_000) }).strict())
    // The message is rendered when a request is checked, so it is in that request's language.
    .refine((layout) => Object.keys(layout).length <= 30, { error: () => m.srv_workflow_layout_too_many() })
    .optional(),
  budget: workflowNumber.nullable().optional(),
};
const modelLevel = z.object({ light: modelArg.optional(), balanced: modelArg.optional(), strong: modelArg.optional() }).strict();

/** Open project: a finished task's worktree, or the person's own checkout. */
const launchTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), workItemId: id }).strict(),
  z.object({ kind: z.literal('main') }).strict(),
]);
/** The switches the person flipped in the Plan, by step or service id. */
const launchChoices = z.record(z.string().min(1).max(64), z.boolean());

const setupProviderId = z.enum(SETUP_ORDER as [SetupProviderId, ...SetupProviderId[]]);
const projectLeadSelection = z.object({
  agentId: id.nullable(),
  autonomy: z.enum(['auto', 'autonomous', 'approval']),
  instructions: z.string().max(16_000),
  allowances: z.array(z.enum(ALLOWANCE_IDS)).max(ALLOWANCE_IDS.length).optional(),
}).strict();

export const schemas = {
  projectRun: z.object({ budget: z.number().int().min(1).max(100_000), deadline: z.string().min(1).max(64), paidServers: z.array(z.string().min(1).max(200)).max(50).optional(), paidCaps: z.record(z.string().min(1).max(200), z.number().int().min(1).max(1_000_000)).optional() }).strict(),
  projectLead: projectLeadSelection.extend({ expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict(),
  setupProvider: z.object({ provider: setupProviderId }).strict(),
  providerPause: z.object({ paused: z.boolean() }).strict(),
  programShow: z.object({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ +-]{0,80}$/), path: z.string().min(1).max(4096).optional() }).strict(), // keyword-ok: program names, machine text
  toolInstall: z.object({ programs: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,40}$/)).min(1).max(20) }).strict(),
  setupFolder: z.object({ path: z.string().min(1).max(4096) }).strict(),
  setupChooseFolder: z.object({ start: z.string().max(4096).optional() }).strict(),
  setupProject: z.discriminatedUnion('mode', [
    z.object({
      mode: z.literal('new'),
      name: z.string().trim().min(1).max(80),
      location: z.string().min(1).max(4096),
      inPlace: z.boolean().optional(),
      description: z.string().max(BRIEF_TEXT_MAX).optional(),
      templateId: z.string().min(1).max(80).optional(),
      agentIds: z.array(z.string().min(1).max(80)).max(200).optional(),
      projectLead: projectLeadSelection.optional(),
    }).strict(),
    z.object({
      mode: z.literal('existing'),
      path: z.string().min(1).max(4096),
      name: z.string().trim().max(80).optional(),
      description: z.string().max(BRIEF_TEXT_MAX).optional(),
      initGit: z.boolean().optional(),
      agentIds: z.array(z.string().min(1).max(80)).max(200).optional(),
      projectLead: projectLeadSelection.optional(),
    }).strict(),
  ]),
  registerProject: z.object({
    repoPath: z.string().min(1).max(4096),
    name: z.string().trim().max(120).optional(),
    priority: z.number().int().min(-100).max(100).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  updateProject: z.object({
    name: z.string().trim().min(1).max(120).optional(),
    priority: z.number().int().min(-100).max(100).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  createWorkItem: z.object({
    type: z.enum(WORK_ITEM_TYPES),
    title: z.string().trim().min(1).max(300),
    description: z.string().max(BRIEF_TEXT_MAX).optional(),
    acceptance: z.array(z.string().trim().min(1).max(1000)).max(30).optional(),
    acceptanceChecks: acceptanceChecksSchema.nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
    parentId: id.optional(),
    template: workflowKey.optional(),
    preferredLeadAgentId: id.optional(),
    approvalPhases: z.array(z.string().max(40)).max(20).optional(),
    dependsOn: z.array(id).max(50).optional(),
  }).strict(),
  start: z.object({
    template: workflowKey.optional(),
    maxExecutions: z.number().int().min(1).max(200).optional(),
    /** At the project's "tasks at once" limit, queue the work item in Ready instead of refusing. */
    queue: z.boolean().optional(),
  }).strict(),
  resume: z.object({
    note: z.string().trim().max(4000).optional(),
    maxExecutions: z.number().int().min(1).max(500).optional(),
    /** The person's Restart of a run that used up its allowance: a fresh allowance of its starting size. */
    restart: z.literal(true).optional(),
  }).strict(),
  /** Why the person stops the work: the lead reads it before the next plan (roadmap/unfinished.ts). */
  cancel: z.object({ reason: z.string().trim().max(2000).optional() }).strict(),
  comment: z.object({
    kind: z.enum(['comment', 'change_request', 'stop']).default('comment'),
    // The project's Board settings "comment max length" (at most 50 000) is checked by the conversation.
    body: z.string().trim().min(1).max(BRIEF_TEXT_MAX),
  }).strict(),
  decision: z.object({
    decision: z.enum(['approve', 'request_changes']),
    comment: z.string().trim().max(4000).optional(),
  }).strict(),
  transition: z.object({
    to: z.enum(STATES),
    reason: z.string().max(2000).optional(),
    expectedVersion: z.number().int().positive().optional(),
    /** Done without proof: the person's own word, with the reason (workflow/evidence.ts). */
    assert: z.boolean().optional(),
  }).strict(),
  evidence: z.object({ criterion: z.number().int().min(0), reason: z.string().trim().min(1).max(2000) }).strict(),
  reopen: z.object({ reason: z.string().trim().min(1).max(2000) }).strict(),
  createWorktree: z.object({ baseRef: z.string().min(1).max(200).regex(/^[^\s~^:?*[\\]+$/).optional() }).strict(),
  checkpoint: z.object({ message: z.string().trim().min(1).max(500) }).strict(),
  removeWorktree: z.object({
    approval: z.object({ approvedBy: z.string().trim().min(1).max(80), reason: z.string().max(2000).optional() }).strict().optional(),
  }).strict(),
  updateWorkItem: z.object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(BRIEF_TEXT_MAX).optional(),
    acceptance: z.array(z.string().trim().min(1).max(1000)).max(30).optional(),
    acceptanceChecks: acceptanceChecksSchema.nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
    template: workflowKey.optional(),
    approvalPhases: z.array(z.string().max(40).regex(/^[a-z_]+$/)).max(20).optional(),
    allocation: z.object({
      mode: z.enum(['auto', 'preferred', 'manual']),
      leadAgentId: id.nullable().optional(),
      reviewerAgentIds: z.array(id).max(4).optional(),
    }).strict().optional(),
    pinnedSkillIds: z.array(id).max(8).optional(),
    pinnedDocumentIds: z.array(id).max(10).optional(),
    // No `raise` from HTTP: only the orchestrator raises a weight on its own.
    weight: z.object({ weight: z.enum(WEIGHTS), reason: z.string().max(300).optional() }).strict().optional(),
    expectedVersion: z.number().int().positive().optional(),
  }).strict(),
  chatMessage: z.object({
    conversationId: id.optional(),
    taskId: id.optional(),
    queue: z.boolean().optional(),
    agentId: id.nullable().optional(),
    skillId: id.nullable().optional(),
    provider: provider.nullable().optional(),
    model: modelArg.nullable().optional(),
    effort: z.string().regex(/^[a-z]{1,20}$/).nullable().optional(),
    autonomy: z.enum(AUTONOMY).optional(),
    workMode: z.enum(WORK_MODES).optional(),
    learnIntent: z.boolean().optional(),
    // Empty when the message carries only files; the chat service checks that one of them is there.
    message: z.string().trim().max(BRIEF_TEXT_MAX).default(''),
    attachmentIds: z.array(id).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  }).strict(),
  adoptAttachments: z.object({ attachmentIds: z.array(id).min(1).max(50) }).strict(),
  hubSettings: z.object({
    onTask: z.enum(['ask', 'go']).optional(),
    planningOpinions: z.number().int().optional(),
    reviewRounds: z.number().int().optional(),
    restarts: z.number().int().optional(),
    strictness: z.enum(REVIEW_STRICTNESS).optional(),
    mergeAtEnd: z.boolean().optional(),
    mergeBranch: z.string().min(1).max(200).nullable().optional(),
  }).strict(),
  // The agent whose ideas are asked for: the query of the list, the body of a refresh.
  hubAgent: z.object({ agentId: z.string().min(1) }).strict(),
  hubGoal: z.object({ text: z.string().trim().min(1).max(4000), agentId: z.string().min(1).nullable().optional() }).strict(),
  taskChoice: z.object({ autonomy: z.enum(AUTONOMY) }).strict(),
  nextStepPlan: z.object({ autonomy: z.enum(AUTONOMY).optional() }).strict(),
  browserWaitAnswer: z.object({ answer: z.enum(['approved', 'declined', 'done']) }).strict(),
  browserPassword: z.object({ value: z.string().min(1).max(1000).optional(), site: z.string().max(2000).nullable().optional(), username: z.string().max(1000).nullable().optional(), totp: z.string().max(2000).nullable().optional() }).strict(),
  projectKey: z.object({ value: z.string().min(1).max(MAX_KEY_VALUE) }).strict(),
  taskAnswer: z.object({ answer: z.enum(['yes', 'no', 'merge_only']), roadmapProposalIds: z.array(z.string().min(1).max(64)).max(10).optional(), roadmapVersion: z.number().int().nonnegative().optional() }).strict(),
  taskUnblock: z.object({ expectedRecovery: recoveryBindingSchema.optional(), choice: z.union([z.number().int().min(0).max(9), z.enum(['retry', 'stop', 'more_runs']), z.object({ instruction: z.string().trim().min(1).max(4000), label: z.string().trim().min(1).max(200).optional() }).strict()]) }).strict(),
  taskUndoRecovery: z.object({ checkpointEventId: z.number().int().positive() }).strict(),
  // publish: the person's "merge and publish" (the board's Live column): the next publish skips the rules once (golive/service.ts).
  integrate: z.object({ targetBranch: z.string().min(1).max(200).optional(), publish: z.boolean().optional() }).strict(),
  resolveMerge: z.object({ integrationId: id }).strict(),
  createAgent: z.object(agentFields).strict(),
  agentFromProposal: z.object({
    agent: z.object(agentFields).strict(),
    skills: z.array(z.object({ skillId: id, mode: z.enum(['mandatory', 'dynamic']) }).strict()).max(20),
    mcp: z.array(z.object({ serverName: z.string().min(1).max(200), instruction: mcpInstruction }).strict()).max(10).optional(),
  }).strict(),
  updateAgent: z.object(agentFields).partial().strict(),
  identityPreview: z.object({ name: z.string().max(80), role: z.string().max(120), persona: persona.optional() }).strict(),
  createDocument: z.object({
    docType: z.enum(DOC_TYPES).default('note'),
    title: z.string().trim().min(1).max(200),
    content: z.string().max(200_000),
    workItemId: id.nullable().optional(),
  }).strict(),
  editDocument: z.object({
    content: z.string().max(200_000),
    title: z.string().trim().min(1).max(200).optional(),
    expectedVersion: z.number().int().min(0),
  }).strict(),
  protection: z.object({ humanProtected: z.boolean() }).strict(),
  proposalDecision: z.object({ decision: z.enum(['accept', 'reject']) }).strict(),
  createSkill: z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).default(''),
    body: z.string().min(1).max(200_000),
    agentIds: z.array(id).max(100).optional(),
    active: z.boolean().optional(),
    projectId: id.optional(),
  }).strict(),
  importSkill: z.object({ content: z.string().min(1).max(256 * 1024), name: z.string().trim().max(120).optional(), projectId: id.optional() }).strict(),
  importSkillUrl: z.object({ url: z.string().trim().min(1).max(2048), projectId: id.optional() }).strict(),
  projectSkills: z.object({ skillIds: z.array(id).min(1).max(200) }).strict(),
  projectAgents: z.object({ agentIds: z.array(id).min(1).max(200) }).strict(),
  securityAgents: z.object({ agentIds: z.array(id).max(200) }).strict(),
  installSkillTemplate: z.object({ templateId: z.string().trim().min(1).max(80), skills: z.array(z.string().trim().min(1).max(120)).min(1).max(200).optional() }).strict(),
  updateSkill: z.object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).optional(),
    body: z.string().min(1).max(200_000).optional(),
    agentIds: z.array(id).max(100).optional(),
    active: z.boolean().optional(),
  }).strict(),
  skillTrust: z.object({ trust: z.enum(['untrusted', 'trusted', 'blocked']), acknowledgeExecutable: z.boolean().optional() }).strict(),
  skillAssignment: z.object({
    agentId: id.nullable().optional(),
    phase: z.string().max(40).regex(/^[a-z_]+$/).nullable().optional(),
    projectId: id.nullable().optional(),
    mode: z.enum(['mandatory', 'dynamic', 'disabled']),
  }).strict(),
  skillPaths: z.object({ paths: z.array(z.string().min(1).max(1024)).max(20) }).strict(),
  sentry: z.object({
    organization: z.string().trim().min(1).max(100).regex(/^[\w.-]+$/),
    project: z.string().trim().min(1).max(100).regex(/^[\w.-]+$/),
    baseUrl: z.string().url().max(300).optional(),
    mode: z.enum(SENTRY_MODES as [string, ...string[]]).optional(),
    environments: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
    minLevel: z.enum(['debug', 'info', 'warning', 'error', 'fatal']).optional(),
    dailyRunLimit: z.number().int().min(1).max(1000).nullable().optional(),
    enabled: z.boolean().optional(),
    webhookSecret: z.string().max(500).optional(),
    apiToken: z.string().max(500).optional(),
  }).strict(),
  errorTracking: z.object({
    enabled: z.boolean().optional(),
    mode: z.enum(ERROR_MODES as [string, ...string[]]).optional(),
    minLevel: z.enum(ERROR_LEVELS).optional(),
    environments: z.array(z.enum(ERROR_ENVIRONMENTS)).max(4).optional(),
    browser: z.boolean().optional(),
  }).strict(),
  errorTicket: z.object({ status: z.enum(['open', 'resolved', 'ignored']) }).strict(),
  createWorkflow: z.object({ fromKey: workflowKey, name: workflowFields.name.optional() }).strict(),
  checkWorkflow: z.object(workflowFields).strict(),
  saveWorkflow: z.object({ ...workflowFields, version: z.number().int().positive() }).strict(),
  modelLevels: z.object({ 'claude-code': modelLevel.optional(), codex: modelLevel.optional(), antigravity: modelLevel.optional() }).strict(),
  gitGraphPage: z.object({
    skip: z.number().int().min(0).max(MAX_SKIP),
    limit: z.number().int().min(1).max(1000),
    tips: z.array(z.string().regex(/^[0-9a-f]{7,40}$/)).min(1).max(MAX_GRAPH_TIPS),
  }).strict(),
  gitCommit: z.object({
    scope: z.string().min(1).max(64),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(500),
    // The status entries the person saw, checked against the folder's status at commit time.
    seen: z.array(z.object({
      status: z.string().length(2),
      path: z.string().min(1).max(4096),
      from: z.string().min(1).max(4096).optional(),
    }).strict()).min(1).max(500),
    message: z.string().trim().min(1).max(5000),
  }).strict(),
  gitDiscard: z.object({
    scope: z.string().min(1).max(64),
    seen: z.array(z.object({ status: z.string().length(2), path: z.string().min(1).max(4096), from: z.string().min(1).max(4096).optional() }).strict()).min(1).max(5000),
  }).strict(),
  sentryOptions: z.object({
    baseUrl: z.string().url().max(300).optional(),
    apiToken: z.string().max(500).optional(),
    organization: z.string().trim().min(1).max(100).regex(/^[\w.-]+$/).optional(),
    project: z.string().trim().min(1).max(100).regex(/^[\w.-]+$/).optional(),
  }).strict(),
  mcpAssign: z.object({
    provider,
    serverName: z.string().min(1).max(200),
    agentId: id,
    instruction: mcpInstruction,
  }).strict(),
  mcpEdit: z.object({ instruction: mcpInstruction }).strict(),
  mcpRegistrySearch: z.object({ query: mcpLookup }).strict(),
  mcpReadmeFill: z.object({ input: mcpLookup, projectId: id }).strict(),
  mcpPreview: z.object({ spec: mcpSpec, providers: mcpProviders }).strict(),
  mcpInstall: z.object({
    spec: mcpSpec,
    providers: mcpProviders,
    source: z.enum(['form', 'registry', 'readme']),
    registryId: z.string().max(300).optional(),
  }).strict(),
  mcpToolPolicy: z.object({
    mode: z.enum(['all', 'read_only', 'choose']),
    allowed: z.array(z.string().max(128)).max(300).optional(),
  }).strict(),
  /** The built-in Context7: its switch, the CLIs it is ticked for, and the optional API key (a string sets it, null removes it). */
  context7Update: z.object({
    enabled: z.boolean().optional(),
    providers: z.object({ 'claude-code': z.boolean().optional(), codex: z.boolean().optional(), antigravity: z.boolean().optional() }).strict().optional(),
    apiKey: z.string().min(1).max(500).nullable().optional(),
  }).strict(),
  /** The built-in Images: its switch. */
  imagesUpdate: z.object({ enabled: z.boolean().optional() }).strict(),
  licence: z.union([
    z.object({ key: z.string().min(1).max(4096) }).strict(),
    z.object({ code: z.string().min(1).max(64), accepted: z.object({ terms: z.string().min(1).max(64), privacy: z.string().min(1).max(64) }).strict() }).strict(),
  ]),
  licenceMove: z.object({ code: z.string().min(1).max(64), fromDeviceId: z.string().min(1).max(128), accepted: z.object({ terms: z.string().min(1).max(64), privacy: z.string().min(1).max(64) }).strict() }).strict(),
  launchPlan: z.object({ target: launchTarget, choices: launchChoices.optional() }).strict(),
  launchPort: z.object({ port: z.number().int().min(1).max(65535).nullable() }).strict(),
  launchStart: z.object({
    target: launchTarget,
    choices: launchChoices.optional(),
    commitMessage: z.string().min(1).max(500).optional(),
    /** The `digest` of the Plan the person saw: a plan that changed since is refused. */
    planDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict(),
};

/** An integer query parameter clamped to [min, max]; absent, empty or not a number gives the fallback. */
function intQuery(value: string | null, fallback: number, min: number, max: number): number {
  const n = value === null || value.trim() === '' ? Number.NaN : Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback;
}

/** A text past its limit is the one refusal a person can act on, so it says both lengths; undefined for any other. */
function tooLongText(value: unknown, issues: z.core.$ZodIssue[]) {
  const issue = issues.length === 1 ? issues[0]! : undefined;
  if (issue?.code !== 'too_big' || issue.origin !== 'string') return undefined;
  const text = issue.path.reduce<unknown>((at, key) => (at as Record<PropertyKey, unknown> | undefined)?.[key], value);
  if (typeof text !== 'string') return undefined;
  const count = new Intl.NumberFormat(getLocale());
  return m.srv_core_text_too_long({ length: count.format(text.length), max: count.format(Number(issue.maximum)) });
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new DomainError('validation_error', tooLongText(value, result.error.issues) ?? m.srv_core_invalid_request_body(), {
      issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

export function createHttpServer(runtime: Runtime, options: HttpOptions): Server {
  const liveVoice = new LiveVoice({
    enabled: true,
    selectProvider: async () => {
      const health = await runtime.providers.get().catch(() => []);
      const ready = (id: string) => health.some(entry => entry.provider === id && entry.installed && entry.auth.state === 'logged_in');
      if (ready('codex')) return 'codex';
      if (ready('antigravity')) return 'antigravity';
      return null;
    },
    // A session is use of its CLI until it closes: the CLI is not updated under it.
    use: (provider, signal) => runtime.monitor.use(provider, signal),
  });
  let ownerEpoch = runtime.publish.ownerTokenVersion;
  let ownerToken = options.token;
  const tickets = new Map<string, { expires: number; epoch: number }>();
  const currentOwnerToken = (): string => {
    if (ownerEpoch !== runtime.publish.ownerTokenVersion) {
      ownerToken = loadOrCreateToken(runtime.config.tokenPath);
      ownerEpoch = runtime.publish.ownerTokenVersion;
      tickets.clear();
      liveVoice.close();
    }
    return ownerToken;
  };
  const ownerSessionPath = (): string => {
    currentOwnerToken();
    for (const [key, value] of tickets) if (value.expires <= Date.now()) tickets.delete(key);
    if (tickets.size >= 20) tickets.delete(tickets.keys().next().value!);
    const ticket = randomBytes(32).toString('hex');
    tickets.set(ticket, { expires: Date.now() + 60_000, epoch: ownerEpoch });
    return `/owner-session?ticket=${ticket}`;
  };
  const routes: Route[] = [];
  const add = (method: string, pattern: string, handler: Handler, extra: Partial<Route> = {}) => {
    const keys: string[] = [];
    const regex = new RegExp(`^${pattern.replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
      keys.push(key);
      return '([^/]+)';
    })}$`);
    routes.push({ method, regex, keys, handler, ...extra });
  };

  const { projects, workItems, worktrees, agents, events, providers, orchestrator, workflows } = runtime;
  const externalAgents = new ExternalAgents(runtime);
  add('GET', '/api/external-access', () => externalAgents.view());
  add('POST', '/api/external-access', ({ body, actor }) => externalAgents.issue(body, actor), { noIdempotency: true });
  add('DELETE', '/api/external-access', ({ actor }) => externalAgents.revoke(actor), { noIdempotency: true });

  addIntakeAndVoiceRoutes(add, runtime, liveVoice, schemas.setupProject);
  addBoardDecisionRoutes(add, runtime);

  addCatalogRoutes(add, runtime.catalog, runtime.repositoryProjects, runtime.repositoryDirectory, runtime.repositoryRecommendations);

  add('GET', '/api/power', () => runtime.power.state());
  add('PUT', '/api/power', ({ body }) => { const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), body); if (!enabled) liveVoice.suspendPower(); return runtime.power.set(enabled); }, { noIdempotency: true });

  add('GET', '/api/health', () => ({ ok: true, time: now(), lastEventId: events.lastId() }));
  // Only a holder of owner authority can mint a one-use, short-lived browser pairing link.
  add('POST', '/api/owner-session', ({ body }) => {
    parse(z.object({}).strict(), body);
    return { path: ownerSessionPath() };
  }, { noIdempotency: true });

  add('GET', '/api/project-overview', () => projectOverview(runtime));
  add('GET', '/api/projects', ({ query }) => projects.list({ includeArchived: query.get('includeArchived') === '1' }).map((p) => ({ ...p, stats: projectStats(runtime, p.id) })));
  add('GET', '/api/dashboard', () => dashboard(runtime));
  // The Dashboard's project cards: languages, stack and commit activity of each project's repository.
  add('GET', '/api/dashboard/code', () => codeStats(projects.list()));
  // The topbar search (ContentTrail's global search): the project's work items, conversations and
  // documents, the skills and the AI team. projectId is optional; without it only the last two.
  const search = new SearchService({ db: runtime.db, projects, knowledge: runtime.knowledge });
  add('GET', '/api/search', ({ query }) => search.search(query.get('q') ?? '', { projectId: query.get('projectId') || null, deep: query.get('deep') === '1' }));
  add('POST', '/api/projects', ({ body, actor }) => projects.registerExisting(parse(schemas.registerProject, body), actor), { status: 201 });
  add('GET', '/api/projects/:projectId', ({ params }) => projects.get(params.projectId!));
  add('GET', '/api/projects/:projectId/dynamic-workflow', ({params}) => runtime.dynamicWorkflow.get(params.projectId!));
  add('PATCH', '/api/projects/:projectId/dynamic-workflow', ({params,body,actor}) => runtime.dynamicWorkflow.update(params.projectId!, parse(dynamicUpdateSchema,body),actor));
  add('POST', '/api/projects/:projectId/dynamic-workflow/reset', ({params,body,actor}) => runtime.dynamicWorkflow.reset(params.projectId!, parse(dynamicResetSchema,body),actor));
  add('GET', '/api/projects/:projectId/lead', ({ params }) => {
    const projectId = params.projectId!;
    const state = runtime.projectLead.get(projectId);
    // The owner's allowances used in the last 7 days (authority.allowance_used), shown beside each tick.
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const allowanceUses = Object.fromEntries((runtime.db.prepare("SELECT json_extract(payload, '$.allowance') AS allowance, COUNT(*) AS uses FROM events WHERE project_id = ? AND type = 'authority.allowance_used' AND created_at >= ? GROUP BY 1")
      .all(projectId, since) as Array<{ allowance: string; uses: number }>).map((row) => [row.allowance, row.uses]));
    // Read-only, bounded and task-scoped: allowances cannot be pooled across tasks.
    const where = 'FROM chat_tasks WHERE project_id = ? AND dismissed = 0';
    const total = (runtime.db.prepare(`SELECT COUNT(*) total ${where}`).get(projectId) as { total: number }).total;
    const rows = runtime.db.prepare(`SELECT id ${where} ORDER BY updated_at DESC, rowid DESC LIMIT 8`).all(projectId) as Array<{ id: string }>;
    return { ...state, allowanceUses, operating: { total, tasks: rows.map(({ id }) => {
      const task = runtime.chat.tasks.get(id);
      return { id, title: task.title, blocker: task.question?.kind === 'unblock' ? task.question.why ?? task.question.text : task.question?.text ?? null,
        resources: leadResourceSnapshot(runtime.db, id, runtime.monitor) };
    }) } };
  });
  add('GET', '/api/projects/:projectId/run', ({ params }) => ({ run: runtime.projectRun.get(params.projectId!), progress: runtime.projectRun.progress(params.projectId!) }));
  add('POST', '/api/projects/:projectId/run', ({ params, body, actor }) => runtime.projectRun.start(params.projectId!, parse(schemas.projectRun, body), actor));
  add('DELETE', '/api/projects/:projectId/run', ({ params, actor }) => runtime.projectRun.stop(params.projectId!, 'person', actor));
  add('PATCH', '/api/projects/:projectId/lead', ({ params, body, actor }) => runtime.projectLead.update(params.projectId!, parse(schemas.projectLead, body), actor));
  // Folder browser for "Register a project": directory names only, never file names or contents.
  add('GET', '/api/fs/folders', ({ query }) => listFolders(
    { ...(query.get('path') ? { path: query.get('path')! } : {}), showHidden: query.get('hidden') === '1' },
    { config: runtime.config, registered: new Set(projects.list({ includeArchived: true }).map((p) => p.repoPath)) },
  ));
  add('PATCH', '/api/projects/:projectId', ({ params, body, actor }) => projects.update(params.projectId!, parse(schemas.updateProject, body), actor));
  add('POST', '/api/projects/:projectId/archive', ({ params, actor }) => projects.archive(params.projectId!, actor));
  // The project card's pause: stops the project's running work and starts nothing new until resumed.
  add('POST', '/api/projects/:projectId/pause', ({ params, actor }) => orchestrator.pauseProject(params.projectId!, actor));
  add('POST', '/api/projects/:projectId/resume', ({ params, actor }) => orchestrator.resumeProject(params.projectId!, actor));
  // The project card's folder icon: opens the project folder in Finder or File Explorer.
  add('POST', '/api/projects/:projectId/open-folder', async ({ params }) => {
    const project = projects.get(params.projectId!);
    await runtime.openFolder(project.repoPath);
    return {};
  }, { noIdempotency: true });
  // The app shows this project now; the website's catalog card names it (catalog/presence.ts).
  add('POST', '/api/projects/:projectId/opened', ({ params }) => runtime.presence.opened(params.projectId!), { noIdempotency: true });

  add('GET', '/api/projects/:projectId/work-items', ({ params }) => {
    projects.get(params.projectId!);
    return workItems.list(params.projectId!);
  });
  add('POST', '/api/projects/:projectId/work-items', ({ params, body, actor }) => {
    const input = parse(schemas.createWorkItem, body);
    return workItems.create(stripUndefined({ projectId: params.projectId!, ...input }), actor);
  }, { status: 201 });
  add('GET', '/api/projects/:projectId/board', ({ params }) => boardSnapshot(runtime, params.projectId!));
  add('GET', '/api/projects/:projectId/work-item-links', ({ params }) => {
    projects.get(params.projectId!);
    return Object.fromEntries(projectWorkItemLinks(runtime.db, params.projectId!));
  });
  add('GET', '/api/projects/:projectId/scheduled-tasks', ({ params, query }) => runtime.scheduledTasks.list(params.projectId!, query.get('archived') === '1'));
  add('POST', '/api/projects/:projectId/scheduled-tasks', ({ params, body, actor }) => runtime.scheduledTasks.create(params.projectId!, body, actor), { status: 201 });
  add('GET', '/api/projects/:projectId/scheduled-tasks/:scheduleId', ({ params }) => runtime.scheduledTasks.get(params.projectId!, params.scheduleId!));
  add('PATCH', '/api/projects/:projectId/scheduled-tasks/:scheduleId', ({ params, body, actor }) => runtime.scheduledTasks.update(params.projectId!, params.scheduleId!, body, actor));
  add('POST', '/api/projects/:projectId/scheduled-tasks/:scheduleId/archive', ({ params, body, actor }) => runtime.scheduledTasks.archive(params.projectId!, params.scheduleId!, body, actor));
  add('POST', '/api/projects/:projectId/scheduled-tasks/:scheduleId/run-now', ({ params, body, actor }) => runtime.scheduledTasks.runNow(params.projectId!, params.scheduleId!, body, actor), { status: 201 });
  add('GET', '/api/projects/:projectId/scheduled-tasks/:scheduleId/history', ({ params, query }) => runtime.scheduledTasks.history(params.projectId!, params.scheduleId!, query.has('limit') ? Number(query.get('limit')) : 50));
  add('GET', '/api/projects/:projectId/board-settings', ({ params }) => runtime.boardSettings.get(params.projectId!));
  // The person approves the one database the project's tests name, or takes that back (boardSettings.ts).
  add('PUT', '/api/projects/:projectId/test-database', ({ params, body, actor }) => {
    const saved = runtime.boardSettings.approveTestDatabase(params.projectId!, parse(z.object({ connection: z.string().min(1).max(40), database: z.string().min(1).max(200) }).strict(), body), actor);
    // A run that waited for this approval goes on (orchestrator.ts resumeForTestDatabase).
    orchestrator.resumeForTestDatabase(params.projectId!, actor);
    return saved;
  });
  add('DELETE', '/api/projects/:projectId/test-database', ({ params, actor }) => runtime.boardSettings.withdrawTestDatabase(params.projectId!, actor));
  add('PATCH', '/api/projects/:projectId/board-settings', ({ params, body, actor }) => {
    const saved = runtime.boardSettings.save(params.projectId!, parse(z.record(z.string(), z.union([z.number(), z.boolean(), z.string().max(1000), z.null()])), body), actor);
    // A higher limit or the switch turned on: queued work may start now; a run that waited for desktop apps goes on.
    orchestrator.fillSlots(params.projectId!);
    orchestrator.resumeForDesktopApps(params.projectId!, actor);
    return saved;
  });
  // ContentTrail's archive view: archived work items, with the title of the parent they belong to.
  add('GET', '/api/projects/:projectId/archive', ({ params }) => {
    projects.get(params.projectId!);
    return workItems.list(params.projectId!, { archived: true }).map((item) => ({ ...item, parentTitle: item.parentId ? workItems.get(item.parentId).title : null }));
  });
  // ContentTrail's "archive all items" on the Done column.
  add('POST', '/api/projects/:projectId/archive-done', ({ params, actor }) => {
    projects.get(params.projectId!);
    return workItems.archiveDone(params.projectId!, actor);
  });
  add('POST', '/api/work-items/:workItemId/archive', ({ params, actor }) => ({ archived: workItems.archive(params.workItemId!, actor).map((i) => i.id) }));
  add('POST', '/api/work-items/:workItemId/restore', ({ params, actor }) => ({ restored: workItems.restore(params.workItemId!, actor).map((i) => i.id) }));
  add('DELETE', '/api/work-items/:workItemId', ({ params, actor }) => ({ deleted: workItems.remove(params.workItemId!, actor).map((i) => i.id) }));
  add('GET', '/api/work-items/:workItemId', ({ params }) => ({ ...workItems.get(params.workItemId!), createdBy: workItems.createdBy(params.workItemId!) }));
  add('PATCH', '/api/work-items/:workItemId', ({ params, body, actor }) => workItems.update(params.workItemId!, stripUndefined(parse(schemas.updateWorkItem, body)) as Parameters<typeof workItems.update>[1], actor));
  add('POST', '/api/work-items/:workItemId/reopen', ({ params, body, actor }) => {
    const { reason } = parse(schemas.reopen, body);
    if (orchestrator.openRun(params.workItemId!)) throw new DomainError('conflict', m.srv_core_open_run_conflict(), {workItemId:params.workItemId});
    return workItems.reopen(params.workItemId!, {actor, reason});
  });
  add('POST', '/api/work-items/:workItemId/transition', ({ params, body, actor, idempotencyKey }) => {
    const input = parse(schemas.transition, body);
    if (orchestrator.openRun(params.workItemId!)) {
      throw new DomainError('conflict', m.srv_core_open_run_conflict(), { workItemId: params.workItemId });
    }
    const moved = transaction(runtime.db, () => {
      // Done needs proof for every acceptance criterion (workflow/evidence.ts), or the person's own word with a
      // reason. An epic's criteria are its children's, and a run that wrote no code has nothing to prove, as in the
      // orchestrator's gate. The move's own checks (the state machine, the version) come first, so a refused move
      // leaves no entries behind: all of it is one transaction.
      const item = workItems.get(params.workItemId!);
      const run = orchestrator.latestRun(item.id);
      const gated = input.to === 'done' && item.type !== 'epic' && (!run || run.phases.some((phase) => WRITES_CODE.includes(phase)));
      const gaps = gated ? evidenceGaps(item, run?.id ?? null) : [];
      if (gaps.length && !input.assert) {
        throw new DomainError('conflict', m.srv_work_evidence_missing({ criteria: gaps.map((index) => item.acceptance[index]!).join('; ') }), { criteria: gaps });
      }
      const reason = input.reason?.trim();
      if (gaps.length && !reason) throw new DomainError('validation_error', m.srv_work_assert_reason_required());
      const result = workItems.transition(item.id, input.to, {
        actor,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(idempotencyKey ? { idempotencyKey: `transition:${idempotencyKey}` } : {}),
      });
      if (gaps.length) workItems.addEvidence(item.id, gaps.map((criterion) => ({ kind: 'person' as const, criterion, ref: reason!, runId: null, by: actor })), actor);
      // Done by hand releases dependents and closes the parent as a run's completion does.
      if (result.state === 'done') orchestrator.itemFinished(result.id);
      return gaps.length ? workItems.get(item.id) : result;
    });
    // Ready is the agents' queue: work moved there starts as soon as an agent is free.
    if (moved.state === 'ready') orchestrator.fillSlots(moved.projectId);
    return moved;
  });
  add('POST', '/api/work-items/:workItemId/evidence', ({ params, body, actor }) => {
    const input = parse(schemas.evidence, body);
    const item = workItems.get(params.workItemId!);
    if (input.criterion >= item.acceptance.length) throw new DomainError('validation_error', m.srv_work_evidence_criterion_unknown());
    return workItems.addEvidence(item.id, [{ kind: 'person', criterion: input.criterion, ref: input.reason, runId: null, by: actor }], actor);
  });

  add('POST', '/api/work-items/:workItemId/worktree', ({ params, body, actor }) => {
    const input = parse(schemas.createWorktree, body);
    return worktrees.create(params.workItemId!, { actor, ...(input.baseRef ? { baseRef: input.baseRef } : {}) });
  }, { status: 201 });
  add('GET', '/api/projects/:projectId/worktrees', ({ params }) => {
    projects.get(params.projectId!);
    return worktrees.list(params.projectId!);
  });
  add('POST', '/api/projects/:projectId/worktrees/reconcile', ({ params, actor }) => worktrees.reconcile(params.projectId!, actor));
  add('GET', '/api/worktrees/:worktreeId', ({ params }) => worktrees.status(params.worktreeId!));
  add('GET', '/api/worktrees/:worktreeId/diff', ({ params }) => worktrees.diff(params.worktreeId!));
  add('POST', '/api/worktrees/:worktreeId/checkpoint', async ({ params, body, actor }) => {
    const input = parse(schemas.checkpoint, body);
    return { checkpoint: await worktrees.checkpoint(params.worktreeId!, { actor, message: input.message }) };
  });
  add('POST', '/api/worktrees/:worktreeId/remove', ({ params, body, actor }) => {
    const input = parse(schemas.removeWorktree, body);
    return worktrees.remove(params.worktreeId!, { actor, ...(input.approval ? { approval: input.approval } : {}) });
  });

  // Workflow control (ENGINEERING.md: POST /work-items/{id}/start|pause|resume|cancel)
  add('POST', '/api/work-items/:workItemId/start', async ({ params, body, actor }) => {
    const input = parse(schemas.start, body);
    // A workflow named in the request has to exist; only the key stored on the work item may fall back.
    if (input.template !== undefined) workflows.requireActive(input.template);
    const options = stripUndefined({ template: input.template, maxExecutions: input.maxExecutions });
    return input.queue ? orchestrator.startOrQueue(params.workItemId!, actor, options) : orchestrator.start(params.workItemId!, actor, options);
  }, { status: 201 });
  add('POST', '/api/work-items/:workItemId/pause', ({ params, actor }) => orchestrator.pause(params.workItemId!, actor));
  add('POST', '/api/work-items/:workItemId/resume', ({ params, body, actor }) => {
    const input = parse(schemas.resume, body);
    // This route is behind the owner-token check (before and after body read); scoped MCP tokens cannot enter.
    const run = orchestrator.latestRun(params.workItemId!);
    const ownerAnswer = Boolean(input.note?.trim()) && Boolean(run?.dynamicContract)
      && run?.blockedDetail?.code === 'lead_question' && run.blockedDetail.class === 'owner';
    return orchestrator.resume(params.workItemId!, actor, input.note, {personConfirmed:ownerAnswer,...(input.maxExecutions ? {maxExecutions:input.maxExecutions} : {}),...(input.restart ? {restart:true} : {})});
  });
  add('POST', '/api/work-items/:workItemId/cancel', ({ params, body, actor }) => orchestrator.cancel(params.workItemId!, actor, parse(schemas.cancel, body ?? {}).reason));
  add('GET', '/api/work-items/:workItemId/run', ({ params }) => {
    workItems.get(params.workItemId!);
    const run = orchestrator.latestRun(params.workItemId!);
    if (!run) return null;
    const chatTask = runtime.chat.tasks.forWorkItem(params.workItemId!)
      ?? (run.state === 'blocked' ? runtime.chat.tasks.listProject(run.projectId).find((task) =>
        task.status === 'unblocking' && task.unblock.current?.workItemId === run.workItemId
        || task.status === 'awaiting_unblock' && task.question?.kind === 'unblock' && task.question.workItemId === run.workItemId) : null);
    const deciding = run.state === 'blocked' && chatTask?.status === 'unblocking'
      && chatTask.unblock.current?.workItemId === run.workItemId ? chatTask : null;
    const leadWaiting = deciding ? runtime.chat.quotaWait(deciding.id) : null;
    const unblockQuestion = chatTask?.status === 'awaiting_unblock' && chatTask.question?.kind === 'unblock' && chatTask.question.workItemId === params.workItemId ? chatTask.question : null;
    const leadDeciding = deciding ? (deciding.speakerAgentId ? agents.get(deciding.speakerAgentId).name : 'Cortex') : undefined;
    // A read projection, never a second recovery state machine. Only this run's current work can
    // claim activity; another child of the same hub task must not look as though it is recovering.
    let recoveryActivity: { state: 'diagnosing' | 'consulting' | 'planning' | 'waiting' | 'needs_input' | 'stopped'; agent?: string; condition?: 'dependency' | 'provider' | 'licence' | 'capacity'; subject?: string; subjectId?: string; subjectState?: string; until?: string | null } | undefined;
    if (run.state === 'blocked') {
      const wait = run.recoveryWait;
      const reviewerWait = orchestrator.scheduledReviewerRouteWait(run.workItemId);
      if (wait) {
        recoveryActivity = { state: 'waiting', condition: wait.condition.kind,
          // The awaited task's state too: one in the Backlog or paused moves only when a person starts it.
          ...(wait.condition.kind === 'dependency' ? (({ id, title, state }) => ({ subject: title, subjectId: id, subjectState: state }))(workItems.get(wait.condition.workItemId)) : {}),
          until: ahead(wait.nextCheckAt) };
      } else if (reviewerWait) {
        recoveryActivity = { state: 'waiting', condition: 'provider',
          until: ahead(reviewerWait.nextCheckAt) };
      } else if (leadWaiting) {
        recoveryActivity = { state: 'waiting', condition: 'provider', agent: leadDeciding, until: leadWaiting.until };
      } else if (deciding) {
        const stage = deciding.unblock.current!.stage;
        recoveryActivity = { state: stage === 'diagnosis' ? 'diagnosing' : stage === 'decision' ? 'planning' : 'consulting', agent: leadDeciding };
      } else if (run.blockedDetail?.code === 'waiting_providers') {
        // The runtime resumes the run once a CLI is free: a wait, never a stop that asks for an instruction.
        const until = run.blockedDetail.providers.map((p) => p.until).filter((u): u is string => Boolean(u)).sort()[0] ?? null;
        recoveryActivity = { state: 'waiting', condition: 'provider', until };
      } else if (run.blockedDetail?.code === 'licence') {
        recoveryActivity = { state: 'waiting', condition: 'licence', until: null };
      } else {
        const decision = unblockQuestion && (!unblockQuestion.stopReason || unblockQuestion.stopReason === 'owner_decision')
          && (unblockQuestion.stopReason === 'owner_decision' || unblockQuestion.ownerField || unblockQuestion.choices.length > 0);
        recoveryActivity = { state: decision ? 'needs_input' : 'stopped' };
      }
    }
    return {
      ...run,
      ...(recoveryActivity ? { recoveryActivity } : {}),
      ...(unblockQuestion ? { unblockQuestion } : {}),
      // The lead is deciding how this blocked run goes on: the person need not act (nor see generic choices).
      ...(leadDeciding ? { leadDeciding } : {}),
      // ...unless its turn is parked on quota: then the person may go on now instead of waiting for it.
      ...(leadWaiting ? { leadWaiting } : {}),
      // Reviews in the order the reviewers were assigned, not the order their parallel runs finished.
      attempts: orchestrator.attempts(run.id).map((a) => {
        // Presentation only: lifecycle completion can include a check that never ran. Bind the
        // receipt to this exact attempt, item and phase; outcome prose is not test evidence.
        const check = runtime.events.matching(run.projectId, 'tests.finished', 'attemptId', a.id)
          .findLast(event => event.actor === 'orchestrator' && event.payload.workItemId === run.workItemId && event.payload.phase === a.phase);
        return {
          ...a,
          ...(check ? { checkResult: { result: typeof check.payload.result === 'string' ? check.payload.result : 'unknown', retrying: check.payload.retrying === true } } : {}),
          knowledgeReads: knowledge.readsFor(a.id),
          reviews: orchestrator.reviews(a.id).sort((x, y) => a.reviewerAgentIds.indexOf(x.reviewerAgentId) - a.reviewerAgentIds.indexOf(y.reviewerAgentId)),
        };
      }),
      executions: orchestrator.executions(run.id),
      // What the agents reported doing, for the task's live line while the run works.
      ...(run.state === 'active' ? { liveSteps: orchestrator.liveSteps(run.id) } : {}),
    };
  });
  add('GET', '/api/artifacts/:artifactId', ({ params }) => orchestrator.artifact(params.artifactId!));
  add('POST', '/api/work-items/:workItemId/comments', ({ params, body, actor }) => {
    const input = parse(schemas.comment, body);
    return runtime.conversation.post(params.workItemId!, input, actor);
  }, { status: 201 });
  add('GET', '/api/work-items/:workItemId/conversation', ({ params }) => runtime.conversation.timeline(params.workItemId!));
  add('POST', '/api/work-items/:workItemId/integrate', ({ params, body, actor }) => {
    const { publish, ...options } = parse(schemas.integrate, body);
    // The go-ahead comes before the merge, so the publish the merge starts already has it.
    if (publish) runtime.goLive.grant(runtime.workItems.get(params.workItemId!).projectId, [params.workItemId!], actor);
    return runtime.integration.integrate(params.workItemId!, actor, stripUndefined(options));
  });
  add('GET', '/api/projects/:projectId/branches', async ({ params }) => {
    const project = projects.get(params.projectId!);
    return projectBranches(project.repoPath, project.defaultBranch);
  });
  add('POST', '/api/work-items/:workItemId/resolve-merge', ({ params, body, actor }) => {
    const { integrationId } = parse(schemas.resolveMerge, body);
    return orchestrator.resolveMerge(params.workItemId!, integrationId, actor);
  }, { status: 201 });
  add('GET', '/api/work-items/:workItemId/integrations', ({ params }) => {
    workItems.get(params.workItemId!);
    return runtime.integration.list(params.workItemId!);
  });
  add('GET', '/api/work-items/:workItemId/worktree', async ({ params }) => {
    workItems.get(params.workItemId!);
    const wt = worktrees.forWorkItem(params.workItemId!);
    return wt ? worktrees.status(wt.id) : null;
  });
  add('GET', '/api/worktrees/:worktreeId/commits', ({ params }) => worktrees.commits(params.worktreeId!));
  add('GET', '/api/worktrees/:worktreeId/commits/:sha', ({ params }) => worktrees.commitDiff(params.worktreeId!, params.sha!));

  // Git page (GIT-VIEW-DESIGN.md). Every call reads the project first, so a wrong project is 404.
  add('GET', '/api/projects/:projectId/git/graph', ({ params, query }) => runtime.git.graph(params.projectId!, {
    limit: intQuery(query.get('limit'), 300, 1, 1000),
    skip: intQuery(query.get('skip'), 0, 0, MAX_SKIP),
    // The page's branch filter: a local branch's name, looked up in the branch list (it never reaches git).
    ...(query.get('branch') ? { branch: query.get('branch')! } : {}),
  }));
  // "Load more": the first page's tips go back in a body, since a list of commit ids can outgrow a URL.
  add('POST', '/api/projects/:projectId/git/graph', ({ params, body }) => {
    projects.get(params.projectId!);
    return runtime.git.graph(params.projectId!, parse(schemas.gitGraphPage, body));
  });
  add('GET', '/api/projects/:projectId/git/changes', ({ params }) => runtime.git.changes(params.projectId!));
  add('GET', '/api/projects/:projectId/git/status', ({ params }) => runtime.git.statusSummary(params.projectId!));
  add('GET', '/api/projects/:projectId/git/changes/diff', ({ params, query }) => runtime.git.changesFileDiff(params.projectId!, query.get('scope') ?? '', query.get('path') ?? ''));
  add('GET', '/api/projects/:projectId/git/commits/:sha', ({ params }) => runtime.git.commitDetail(params.projectId!, params.sha!));
  add('GET', '/api/projects/:projectId/git/commits/:sha/diff', ({ params, query }) => runtime.git.commitFileDiff(params.projectId!, params.sha!, query.get('path') ?? ''));
  add('GET', '/api/projects/:projectId/git/developments/:workItemId', ({ params }) => runtime.git.development(params.projectId!, params.workItemId!));
  // The page's writes: a person commits the files they selected, or pushes/pulls the checkout branch.
  add('POST', '/api/projects/:projectId/git/commit', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return runtime.git.commit(params.projectId!, parse(schemas.gitCommit, body), actor);
  });
  add('POST', '/api/projects/:projectId/git/discard', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return runtime.git.discard(params.projectId!, parse(schemas.gitDiscard, body), actor);
  });
  gitHostingRoutes(runtime, add);
  add('POST', '/api/projects/:projectId/git/push', ({ params, actor }) => runtime.git.push(params.projectId!, actor));
  add('POST', '/api/projects/:projectId/git/pull', ({ params, actor }) => runtime.git.pull(params.projectId!, actor));
  // A Knowledge Base document's "Developments" section: who wrote it and who built on it.
  add('GET', '/api/knowledge/:documentId/developments', ({ params }) => runtime.git.documentDevelopments(params.documentId!));
  add('GET', '/api/projects/:projectId/approvals', ({ params, query }) => {
    projects.get(params.projectId!);
    const state = query.get('state');
    return orchestrator.approvals(params.projectId!, state === 'pending' || state === 'approved' || state === 'changes_requested' || state === 'cancelled' ? state : undefined);
  });
  add('POST', '/api/approvals/:approvalId/decision', ({ params, body, actor }) => {
    const input = parse(schemas.decision, body);
    return orchestrator.decideApproval(params.approvalId!, input.decision, actor, input.comment);
  });
  // Knowledge Base (MASTER-PRD "Knowledge Base — live part of the workflow")
  const { knowledge, skills, sentry, errorTracking } = runtime;
  const docType = (value: string | null): DocType | undefined => (value && (DOC_TYPES as readonly string[]).includes(value) ? value as DocType : undefined);
  add('GET', '/api/projects/:projectId/knowledge', ({ params, query }) => {
    projects.get(params.projectId!);
    const type = docType(query.get('docType'));
    const workItemId = query.get('workItemId');
    return knowledge.list(params.projectId!, { ...(type ? { docType: type } : {}), ...(workItemId ? { workItemId } : {}) }).map(document => ({ ...document, reliability: knowledge.metadata(document.id) }));
  });
  add('POST', '/api/projects/:projectId/knowledge', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    const input = parse(schemas.createDocument, body);
    if (input.workItemId && workItems.get(input.workItemId).projectId !== params.projectId) throw new DomainError('validation_error', m.srv_core_work_item_other_project());
    return knowledge.createDocument({ projectId: params.projectId!, docType: input.docType, title: input.title, content: input.content, workItemId: input.workItemId ?? null }, actor);
  }, { status: 201 });
  add('GET', '/api/projects/:projectId/knowledge/search', ({ params, query }) => {
    projects.get(params.projectId!);
    const type = docType(query.get('docType'));
    return knowledge.search(params.projectId!, query.get('q') ?? '', { limit: Number(query.get('limit') ?? 20) || 20, ...(type ? { docTypes: [type] } : {}) }).map(hit => ({...hit, document:{...hit.document,reliability:knowledge.metadata(hit.document.id)}}));
  });
  add('POST', '/api/projects/:projectId/knowledge/sources', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return knowledge.registerRepositorySource(params.projectId!, parse(repositorySourceSchema, body), actor);
  }, { status: 201 });
  add('GET', '/api/projects/:projectId/knowledge/state', ({ params }) => knowledge.currentState(params.projectId!));
  add('GET', '/api/projects/:projectId/knowledge/consistency', ({ params }) => checkConsistency({ db: runtime.db, knowledge, projects, workItems }, params.projectId!));
  add('GET', '/api/projects/:projectId/knowledge/graph', ({ params }) => buildKnowledgeGraph({ db: runtime.db, knowledge, projects }, params.projectId!));
  add('GET', '/api/projects/:projectId/knowledge/stale', ({ params }) => {
    projects.get(params.projectId!);
    return knowledge.staleInProject(params.projectId!);
  });
  add('GET', '/api/knowledge/:documentId', ({ params, query }) => {
    const version = query.has('version') ? parse(z.coerce.number().int().positive(),query.get('version')) : undefined;
    const reliability = knowledge.metadata(params.documentId!,version);
    const document = knowledge.getDocument(params.documentId!);
    const decisions = knowledge.decisions.list(document.projectId);
    return {
      decisions: decisions.filter(decision => decision.documentId === document.id && (version === undefined || decision.documentVersion <= version)).map(decision => ({ ...decision, successors: decisions.filter(next => next.supersedes === decision.id).map(({ id, documentId, documentVersion, choice }) => ({ id, documentId, documentVersion, choice })) })),
      document: {...knowledge.getDocument(params.documentId!),reliability},
      attachments: runtime.attachments.forKnowledgeDocument(params.documentId!),
      revisions: knowledge.revisionsWithLinks(params.documentId!),
      proposals: knowledge.proposals(params.documentId!),
      outdated: knowledge.outdatedFor(params.documentId!), reliability,
    };
  });
  add('POST', '/api/knowledge/outdated/:flagId/dismiss', ({ params, actor }) => knowledge.dismissOutdated(params.flagId!, actor));
  add('PATCH', '/api/knowledge/:documentId', ({ params, body, actor }) => {
    const input = parse(schemas.editDocument, body);
    const doc = knowledge.getDocument(params.documentId!);
    if (doc.canonicalKey === 'project:design') return runtime.moodboard.saveDesign(doc.projectId, { content: input.content, expectedVersion: input.expectedVersion, requestId: randomUUID(), reason: m.srv_moodboard_knowledge_edit_reason() }, actor, true);
    return knowledge.humanEdit(params.documentId!, { content: input.content, expectedVersion: input.expectedVersion, ...(input.title ? { title: input.title } : {}) }, actor);
  });
  add('POST', '/api/knowledge/:documentId/protection', ({ params, body, actor }) => {
    const protect = parse(schemas.protection, body).humanProtected;
    if (knowledge.getDocument(params.documentId!).canonicalKey === 'project:design' && !protect) throw new DomainError('forbidden', m.srv_moodboard_permission());
    return knowledge.setProtection(params.documentId!, protect, actor);
  });
  add('GET', '/api/knowledge/:documentId/diff', ({ params, query }) => {
    const from = Number(query.get('from'));
    if (!Number.isInteger(from) || from < 1) throw new DomainError('validation_error', m.srv_core_from_revision());
    const proposalId = query.get('proposal');
    if (proposalId) return knowledge.diff(params.documentId!, from, { proposalId });
    const to = Number(query.get('to'));
    if (!Number.isInteger(to) || to < 1) throw new DomainError('validation_error', m.srv_core_to_revision());
    return knowledge.diff(params.documentId!, from, to);
  });
  add('POST', '/api/knowledge/proposals/:proposalId/decision', ({ params, body, actor }) => {
    const decision = parse(schemas.proposalDecision, body).decision;
    const proposal = runtime.db.prepare('SELECT document_id FROM knowledge_proposals WHERE id=?').get(params.proposalId!) as { document_id: string } | undefined;
    const doc = proposal ? knowledge.getDocument(proposal.document_id) : null;
    return doc?.canonicalKey === 'project:design' ? runtime.moodboard.decideProposal(doc.projectId, params.proposalId!, decision, actor) : knowledge.decideProposal(params.proposalId!, decision, actor);
  });
  add('GET', '/api/work-items/:workItemId/stale', ({ params }) => {
    workItems.get(params.workItemId!);
    return knowledge.staleFor(params.workItemId!);
  });
  add('POST', '/api/work-items/:workItemId/revalidate', ({ params, actor }) => {
    workItems.get(params.workItemId!);
    return knowledge.revalidate(params.workItemId!, actor);
  });
  // The document changes a work item's Knowledge update left for a person to accept or reject.
  add('GET', '/api/work-items/:workItemId/proposals', ({ params }) => {
    workItems.get(params.workItemId!);
    return knowledge.pendingProposalsFor(params.workItemId!);
  });

  // The Agent Hub's prepared ideas, in the language of the page that asks (hubSuggestions.ts). The project is looked up first.
  // `fill=false` only reads them: the hub's reload after a batch is over starts no batch of its own.
  const { hubSuggestions } = runtime;
  add('GET', '/api/projects/:projectId/hub/suggestions', ({ params, query }) => {
    projects.get(params.projectId!);
    const { agentId } = parse(schemas.hubAgent, { agentId: query.get('agentId') ?? undefined });
    // The service shows no ideas for an agent that is not on the team; asked for one, the person gets an error.
    if (!agents.list().some((agent) => agent.id === agentId)) throw new DomainError('not_found', m.srv_chat_hub_agent_unknown(), { agentId });
    return hubSuggestions.view(params.projectId!, agentId, currentLocale(), { fill: query.get('fill') !== 'false' });
  });
  add('POST', '/api/projects/:projectId/hub/suggestions/:suggestionId/use', ({ params }) => {
    projects.get(params.projectId!);
    return hubSuggestions.use(params.projectId!, params.suggestionId!);
  });
  // 202: the new ideas are made in the background; the open hub is told when they are ready.
  add('POST', '/api/projects/:projectId/hub/suggestions/refresh', ({ params, body }) => {
    projects.get(params.projectId!);
    hubSuggestions.refresh(params.projectId!, parse(schemas.hubAgent, body).agentId, currentLocale());
    return { ok: true };
  }, { status: 202 });
  // The person's goal for an empty project, saved as its brief.
  add('PUT', '/api/projects/:projectId/hub/goal', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    const input = parse(schemas.hubGoal, body);
    return hubSuggestions.saveGoal(params.projectId!, { text: input.text, agentId: input.agentId ?? null }, actor, currentLocale());
  });

  // Skills (MASTER-PRD "Skills")
  add('GET', '/api/skills', ({ query }) => skills.list(query.get('projectId') ? { projectId: query.get('projectId')! } : {}));
  add('GET', '/api/skills/sources', () => ({ sources: skills.sources(), configuredPaths: skills.configuredPaths(), nativeSkillControl: NATIVE_SKILL_CONTROL }));
  add('POST', '/api/skills/paths', ({ body, actor }) => ({ configuredPaths: skills.setConfiguredPaths(parse(schemas.skillPaths, body).paths, actor) }));
  add('POST', '/api/skills/discover', ({ actor }) => skills.discover(actor));
  add('POST', '/api/skills', ({ body, actor }) => skills.create(stripUndefined(parse(schemas.createSkill, body)), actor), { status: 201 });
  add('POST', '/api/skills/import', ({ body, actor }) => {
    const input = parse(schemas.importSkill, body);
    return skills.importSkill({ content: input.content, ...(input.name ? { name: input.name } : {}), ...(input.projectId ? { projectId: input.projectId } : {}) }, actor);
  }, { status: 201 });
  add('POST', '/api/skills/import-url', ({ body, actor }) => skills.importFromUrl(stripUndefined(parse(schemas.importSkillUrl, body)), actor), { status: 201 });
  add('GET', '/api/skills/:skillId', ({ params }) => skills.get(params.skillId!));
  add('PATCH', '/api/skills/:skillId', ({ params, body, actor }) => skills.update(params.skillId!, stripUndefined(parse(schemas.updateSkill, body)), actor));
  add('POST', '/api/skills/:skillId/trust', ({ params, body, actor }) => {
    const input = parse(schemas.skillTrust, body);
    return skills.setTrust(params.skillId!, input.trust, actor, { acknowledgeExecutable: input.acknowledgeExecutable === true });
  });
  add('POST', '/api/skills/:skillId/assignments', ({ params, body, actor }) => {
    const input = parse(schemas.skillAssignment, body);
    return skills.assign({ skillId: params.skillId!, mode: input.mode, agentId: input.agentId ?? null, phase: input.phase ?? null, projectId: input.projectId ?? null }, actor);
  }, { status: 201 });
  add('POST', '/api/skill-assignments/:assignmentId/remove', ({ params, actor }) => {
    skills.unassign(params.assignmentId!, actor);
    return { removed: true };
  });
  // Skills per project: only the skills on in a project reach its agents.
  add('GET', '/api/projects/:projectId/skills', ({ params }) => skills.projectSkills(params.projectId!));
  add('POST', '/api/projects/:projectId/skills', ({ params, body, actor }) => skills.activate(params.projectId!, parse(schemas.projectSkills, body).skillIds, actor));
  add('POST', '/api/projects/:projectId/skills/install', ({ params, body, actor }) => {
    const input = parse(schemas.installSkillTemplate, body);
    return skills.installTemplate(params.projectId!, input.templateId, input.skills, actor);
  });
  add('POST', '/api/projects/:projectId/skills/:skillId/off', ({ params, actor }) => {
    skills.deactivate(params.projectId!, params.skillId!, actor);
    return { off: true };
  });
  add('POST', '/api/projects/:projectId/skills/:skillId/remove', ({ params, actor }) => {
    skills.removeFromProject(params.projectId!, params.skillId!, actor);
    return { removed: true };
  });
  add('POST', '/api/projects/:projectId/skills/:skillId/promote', ({ params, actor }) => skills.promoteToTeamCatalog(params.projectId!, params.skillId!, actor));
  // Agents per project: turning an agent off here leaves it active in every other project and the AI team.
  add('GET', '/api/projects/:projectId/agents', ({ params }) => agents.projectAgents(params.projectId!));
  add('POST', '/api/projects/:projectId/agents', ({ params, body, actor }) => {
    const out = agents.activateInProject(params.projectId!, parse(schemas.projectAgents, body).agentIds, actor);
    orchestrator.fillSlots(params.projectId!);
    return out;
  });
  add('POST', '/api/projects/:projectId/agents/:agentId/off', ({ params, actor }) => {
    agents.deactivateInProject(params.projectId!, params.agentId!, actor);
    return { off: true };
  });
  // The agents a security fix in this project goes to first (Security page).
  add('GET', '/api/projects/:projectId/security-agents', ({ params }) => ({ agentIds: agents.securityAgents(params.projectId!) }));
  add('PUT', '/api/projects/:projectId/security-agents', ({ params, body, actor }) => {
    const agentIds = agents.setSecurityAgents(params.projectId!, parse(schemas.securityAgents, body).agentIds, actor);
    orchestrator.fillSlots(params.projectId!);
    return { agentIds };
  });

  // Sentry (MASTER-PRD "Sentry")
  add('GET', '/api/projects/:projectId/sentry', ({ params }) => {
    projects.get(params.projectId!);
    return { integration: sentry.get(params.projectId!), issues: sentry.issues(params.projectId!) };
  });
  add('POST', '/api/projects/:projectId/sentry', ({ params, body, actor }) => {
    const input = parse(schemas.sentry, body);
    return sentry.configure(params.projectId!, stripUndefined({ ...input, mode: input.mode as 'monitor' | 'auto_investigate' | 'auto_fix' | undefined }), actor);
  });
  add('POST', '/api/projects/:projectId/sentry/options', ({ params, body }) => sentry.options(params.projectId!, stripUndefined(parse(schemas.sentryOptions, body))));
  add('POST', '/api/projects/:projectId/sentry/reconcile', ({ params, actor }) => sentry.reconcile(params.projectId!, actor));
  add('GET', '/api/work-items/:workItemId/sentry', ({ params }) => {
    workItems.get(params.workItemId!);
    return sentry.issueForWorkItem(params.workItemId!);
  });

  // Built-in error tracking (errorTracking.ts): settings, the error tickets, and the reporter.
  add('GET', '/api/projects/:projectId/errors', async ({ params }) => ({
    settings: errorTracking.settings(params.projectId!),
    tickets: errorTracking.tickets(params.projectId!),
    limited: errorTracking.limited(params.projectId!),
    reporter: await errorTracking.reporterStatus(params.projectId!),
  }));
  add('POST', '/api/projects/:projectId/errors', ({ params, body, actor }) => {
    const input = parse(schemas.errorTracking, body);
    return errorTracking.configure(params.projectId!, stripUndefined({ ...input, mode: input.mode as 'monitor' | 'auto_investigate' | 'auto_fix' | undefined }), actor);
  });
  add('POST', '/api/projects/:projectId/errors/reporter-task', ({ params, actor }) => errorTracking.addReporterTask(params.projectId!, actor));
  add('POST', '/api/projects/:projectId/errors/:ticketId', ({ params, body, actor }) => errorTracking.setStatus(params.projectId!, params.ticketId!, parse(schemas.errorTicket, body).status, actor));

  // MCP servers of the CLIs, and which team agent gets which (Integrations)
  const { mcp } = runtime;
  /** An assignment of this project; the same 404 for one that does not exist and one of another project. */
  const projectAssignment = (projectId: string, assignmentId: string) => {
    projects.get(projectId);
    const found = mcp.assignments(projectId).find((a) => a.id === assignmentId);
    if (!found) throw new DomainError('not_found', m.srv_mcp_assignment_not_found(), { assignmentId });
    return found;
  };
  add('GET', '/api/projects/:projectId/mcp', async ({ params }) => ({ snapshots: await mcp.snapshots(params.projectId!), assignments: mcp.assignments(params.projectId!) }));
  add('POST', '/api/projects/:projectId/mcp/:provider/refresh', ({ params, actor }) => {
    const cli = provider.safeParse(params.provider);
    if (!cli.success) throw new DomainError('not_found', m.srv_mcp_no_such_cli());
    return mcp.refresh(params.projectId!, cli.data, actor);
  });
  add('POST', '/api/projects/:projectId/mcp/assignments', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return mcp.assign({ projectId: params.projectId!, ...parse(schemas.mcpAssign, body) }, actor);
  }, { status: 201 });
  add('PATCH', '/api/projects/:projectId/mcp/assignments/:assignmentId', ({ params, body, actor }) => {
    const found = projectAssignment(params.projectId!, params.assignmentId!);
    return mcp.updateAssignment(found.id, parse(schemas.mcpEdit, body).instruction, actor);
  });
  add('DELETE', '/api/projects/:projectId/mcp/assignments/:assignmentId', ({ params, actor }) => {
    mcp.removeAssignment(projectAssignment(params.projectId!, params.assignmentId!).id, actor);
    return { removed: true };
  });

  // Installing MCP servers through the CLIs, filling the form, and each server's tools (Integrations).
  // Nothing a spec holds comes back: the install answers per CLI, the preview with masked commands.
  const { mcpInstall, mcpToolLoader, mcpFill } = runtime;
  add('GET', '/api/projects/:projectId/mcp/presets', ({ params }) => inspectMcpPresets(projects.get(params.projectId!).repoPath));
  add('POST', '/api/projects/:projectId/mcp/unity-check', ({ params }) => checkUnityEditor(projects.get(params.projectId!).repoPath), { noIdempotency: true });
  add('POST', '/api/projects/:projectId/mcp/supabase-preset', ({ params, body }) => {
    projects.get(params.projectId!);
    return prepareSupabaseMcp(parse(z.object({ projectRef: z.string().max(100) }).strict(), body).projectRef);
  }, { noIdempotency: true });
  /** The CLI in the path; one that does not exist is 404, as for refresh ("installs" or "assignments" there is no CLI either). */
  const cliParam = (value: string | undefined): ProviderId => {
    const cli = provider.safeParse(value);
    if (!cli.success) throw new DomainError('not_found', m.srv_mcp_no_such_cli());
    return cli.data;
  };
  /** The server in the path: a name the CLIs could have given it (it may go into a `codex mcp get` argv). */
  const serverParam = (value: string | undefined): string => {
    if (value === undefined || !MCP_SERVER_NAME.test(value)) throw new DomainError('validation_error', m.srv_mcp_spec_name());
    return value;
  };
  add('POST', '/api/mcp/registry-search', ({ body }) => mcpFill.registry(parse(schemas.mcpRegistrySearch, body).query));
  add('POST', '/api/mcp/readme-fill', ({ body }) => {
    const input = parse(schemas.mcpReadmeFill, body);
    projects.get(input.projectId);
    // Not in the project's folder: the README is untrusted, so its run starts where there is nothing to read.
    return inFreshFolder(join(runtime.config.home, 'readme-fill'), (cwd) => mcpFill.readme(input.input, cwd));
  }, { noIdempotency: true });
  add('POST', '/api/mcp/preview', ({ body }) => {
    const input = parse(schemas.mcpPreview, body);
    return previewInstall(input.spec, input.providers);
  }, { noIdempotency: true });
  add('GET', '/api/mcp/installs', () => mcpInstall.installs());
  add('POST', '/api/projects/:projectId/mcp/install', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return mcpInstall.install(params.projectId!, parse(schemas.mcpInstall, body), actor);
  }, { noIdempotency: true });
  add('DELETE', '/api/projects/:projectId/mcp/installs/:installId', ({ params, actor }) => mcpInstall.remove(params.projectId!, params.installId!, actor));
  add('GET', '/api/projects/:projectId/mcp/:provider/:server/tools', ({ params }) => {
    const cli = cliParam(params.provider);
    return mcpToolLoader.view(params.projectId!, cli, serverParam(params.server));
  });
  add('POST', '/api/projects/:projectId/mcp/:provider/:server/tools/load', ({ params }) => {
    const cli = cliParam(params.provider);
    return mcpToolLoader.load(params.projectId!, cli, serverParam(params.server));
  });
  add('POST', '/api/projects/:projectId/mcp/:provider/:server/tools', ({ params, body, actor }) => {
    const cli = cliParam(params.provider);
    const server = serverParam(params.server);
    projects.get(params.projectId!);
    return mcpToolLoader.save(params.projectId!, cli, server, parse(schemas.mcpToolPolicy, body), actor);
  });

  // The built-in Context7. A change returns the view once Antigravity is set up (or taken back) for it, so the
  // tile shows what it came to; that sync's own failure is in the view, not an HTTP error. The body can hold
  // the API key, so an Idempotency-Key is ignored: neither a hash of the body nor the answer is kept.
  // A save that changes nothing is a page asking again as it opens (the tile, the settings page), not a click:
  // like the server's start, it sets nothing up from another data folder or with the scripted backend (C10b).
  const { context7 } = runtime;
  add('GET', '/api/projects/:projectId/integrations/cloudflare', ({ params }) => runtime.mcp.cloudflare(params.projectId!));
  add('POST', '/api/projects/:projectId/integrations/cloudflare', ({ params, body, actor }) =>
    runtime.mcp.configureCloudflare(params.projectId!, parse(z.object({ enabled: z.boolean() }).strict(), body).enabled, actor));
  const dbhubUpdate = z.object({ enabled: z.boolean().optional(), dsn: z.string().trim().min(1).max(4000).nullable().optional(), readOnlyUser: z.boolean().optional() }).strict();
  add('GET', '/api/projects/:projectId/integrations/dbhub', ({ params }) => runtime.dbhub.view(params.projectId!));
  add('POST', '/api/projects/:projectId/integrations/dbhub', ({ params, body, actor }) =>
    runtime.dbhub.update(params.projectId!, stripUndefined(parse(dbhubUpdate, body)), actor), { noIdempotency: true });
  add('POST', '/api/projects/:projectId/integrations/dbhub/check', ({ params }) => runtime.dbhub.check(params.projectId!), { noIdempotency: true });
  const telegramUpdate = z.object({ botToken: z.string().trim().min(1).max(200).nullable().optional(), enabled: z.boolean().optional() }).strict();
  add('GET', '/api/integrations/telegram', () => runtime.telegram.view());
  add('POST', '/api/integrations/telegram', ({ body, actor }) => runtime.telegram.update(stripUndefined(parse(telegramUpdate, body)), actor), { noIdempotency: true });
  add('POST', '/api/integrations/telegram/test', () => runtime.telegram.test(), { noIdempotency: true });
  add('POST', '/api/integrations/telegram/unlink', ({ actor }) => runtime.telegram.unlink(actor), { noIdempotency: true });
  const remoteUpdate = z.object({
    enabled: z.boolean().optional(),
    preventSleep: z.boolean().optional(),
    deviceName: z.string().min(1).max(80).optional(),
  }).strict();
  add('GET', '/api/remote', () => runtime.remote.view());
  add('PUT', '/api/remote', ({ body, actor }) => runtime.remote.update(stripUndefined(parse(remoteUpdate, body)), actor), { noIdempotency: true });
  add('POST', '/api/remote/pair', ({ actor }) => runtime.remote.refreshPairing(actor), { noIdempotency: true });
  add('POST', '/api/remote/disconnect', ({ actor }) => runtime.remote.disconnectAll(actor), { noIdempotency: true });
  add('DELETE', '/api/remote', async ({ actor }) => {
    await runtime.phone.setEnabled(false);
    return runtime.remote.unpair(actor);
  }, { noIdempotency: true });
  // Phone access on the computer's own hostname (remote/phone). Never reachable from a phone: not in scope.ts.
  const phoneView = () => ({ ...runtime.phone.status(), team: runtime.phone.teamAvailable, origin: runtime.phone.publicOrigin(), devices: runtime.phone.devices() });
  add('GET', '/api/phone', () => ({ ...phoneView(), historyProjects: TeamWorkspace.historyProjects(runtime.db) }));
  add('GET', '/api/phone/team-history/:projectId', ({ params }) => TeamWorkspace.history(events, params.projectId!));
  add('PUT', '/api/phone', async ({ body }) => {
    await runtime.phone.setEnabled(parse(z.object({ enabled: z.boolean() }), body).enabled);
    return phoneView();
  }, { noIdempotency: true });
  const teamProjects = z.array(z.string().min(1)).min(1);
  add('GET', '/api/phone/team', () => runtime.phone.teamMembers());
  add('POST', '/api/phone/team', ({ body }) => {
    const invite = parse(z.object({ name: z.string().trim().min(1).max(80), projectIds: teamProjects }).strict(), body);
    return runtime.phone.invite(invite.name, invite.projectIds);
  }, { noIdempotency: true });
  add('PUT', '/api/phone/team/:id', ({ params, body }) => {
    runtime.phone.setProjects(params.id!, parse(z.object({ projectIds: teamProjects }).strict(), body).projectIds);
    return runtime.phone.teamMembers();
  });
  add('DELETE', '/api/phone/team/:id', ({ params }) => {
    runtime.phone.removeMember(params.id!);
    return runtime.phone.teamMembers();
  });
  add('POST', '/api/phone/workspace', ({ body }) => runtime.phone.workspace('owner', body), { noIdempotency: true });
  add('POST', '/api/phone/pairings', () => runtime.phone.createPairing(), { noIdempotency: true });
  add('GET', '/api/phone/pairings/:pairingId', ({ params }) => runtime.phone.pairing(params.pairingId!));
  add('POST', '/api/phone/pairings/:pairingId/decision', ({ params, body }) => {
    const input = parse(z.object({ accept: z.boolean(), name: z.string().optional(), comparisonCode: z.string().optional() }), body);
    runtime.phone.decide(params.pairingId!, input.accept, { name: input.name, comparisonCode: input.comparisonCode });
    return phoneView();
  }, { noIdempotency: true });
  add('DELETE', '/api/phone/devices/:deviceId', ({ params }) => { runtime.phone.revoke(params.deviceId!); return phoneView(); }, { noIdempotency: true });
  add('DELETE', '/api/phone/devices', () => { runtime.phone.revokeAll(); return phoneView(); }, { noIdempotency: true });
  const projectTelegramUpdate = telegramUpdate.extend({ photo: z.string().max(3_000_000).optional() });
  add('GET', '/api/projects/:projectId/integrations/telegram', ({ params }) => runtime.telegram.project(params.projectId!).view());
  add('POST', '/api/projects/:projectId/integrations/telegram', ({ params, body, actor }) =>
    runtime.telegram.project(params.projectId!).update(stripUndefined(parse(projectTelegramUpdate, body)), actor), { noIdempotency: true });
  add('POST', '/api/projects/:projectId/integrations/telegram/test', ({ params }) => runtime.telegram.project(params.projectId!).test(), { noIdempotency: true });
  add('POST', '/api/projects/:projectId/integrations/telegram/unlink', ({ params, actor }) => runtime.telegram.project(params.projectId!).unlink(actor), { noIdempotency: true });
  add('GET', '/api/integrations/context7', () => context7.view());
  add('POST', '/api/integrations/context7', async ({ body, actor }) => {
    const { providers, ...rest } = parse(schemas.context7Update, body);
    const before = context7.view();
    const after = context7.update({ ...stripUndefined(rest), ...(providers ? { providers: stripUndefined(providers) } : {}) }, actor);
    const changed = typeof rest.apiKey === 'string' || !sameContext7Choices(before, after);
    if (context7.needsAntigravitySync() && (changed || unaskedSyncAllowed(runtime, { defaultHome: options.defaultHome }))) await context7.syncAntigravity(actor);
    return context7.view();
  }, { noIdempotency: true });

  // The built-in Images: its switch, and whether Codex can make pictures through the person's ChatGPT plan.
  // Reading it probes Codex (cached for a minute), so the page shows what is missing as it is now. A change
  // answers once the tool is set up in Antigravity (or taken back there), as Context7's does, with the same
  // gate for a save that changes nothing.
  const { images } = runtime;
  // Owner authority only. Credentials never enter chat, tool arguments or idempotency storage.
  add('GET', '/api/projects/:projectId/media', ({ params }) => runtime.media.view(params.projectId!), { noIdempotency: true });
  add('PUT', '/api/projects/:projectId/media/gemini', ({ params, body }) => {
    const { apiKey } = parse(z.object({ apiKey: z.string() }).strict(), body);
    return runtime.media.saveGemini(params.projectId!, apiKey);
  }, { noIdempotency: true });
  add('POST', '/api/projects/:projectId/media/gemini/test', ({ params, body }) => {
    parse(z.object({}).strict(), body); return runtime.media.testGemini(params.projectId!);
  }, { noIdempotency: true });
  add('DELETE', '/api/projects/:projectId/media/gemini', ({ params }) => runtime.media.removeGemini(params.projectId!), { noIdempotency: true });
  for (const provider of ['flow', 'flow-music'] as const) {
    add('PUT', `/api/projects/:projectId/media/${provider}`, ({ params, body }) => {
      const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), body);
      return runtime.media.setFlow(params.projectId!, provider, enabled);
    }, { noIdempotency: true });
  }
  add('GET', '/api/projects/:projectId/media/requests', ({ params, query }) => {
    const owner = parse(z.object({ type: z.enum(['conversation', 'work_item']), id: z.string().min(1).max(200) }).strict(), { type: query.get('ownerType'), id: query.get('ownerId') });
    const exists = owner.type === 'conversation'
      ? runtime.db.prepare('SELECT id FROM chat_conversations WHERE id=? AND project_id=?').get(owner.id, params.projectId!)
      : runtime.db.prepare('SELECT id FROM work_items WHERE id=? AND project_id=? AND deleted_at IS NULL').get(owner.id, params.projectId!);
    if (!exists) throw new DomainError('not_found', m.srv_core_no_such_route());
    return { requests: runtime.media.requests(params.projectId!, owner) };
  }, { noIdempotency: true });
  add('GET', '/api/integrations/documents', () => runtime.documents.view(), { noIdempotency: true });
  add('POST', '/api/integrations/documents', ({ body, actor }) => {
    const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), body);
    return runtime.documents.update(enabled, actor);
  }, { noIdempotency: true });
  add('GET', '/api/integrations/images', () => images.view(), { noIdempotency: true });
  add('POST', '/api/integrations/images', async ({ body, actor }) => {
    const input = parse(schemas.imagesUpdate, body);
    const changed = input.enabled !== undefined && input.enabled !== runtime.settings.get('images.enabled');
    const view = await images.update(input, actor);
    if (!images.needsAntigravitySync() || !(changed || unaskedSyncAllowed(runtime, { defaultHome: options.defaultHome }))) return view;
    await images.syncAntigravity(actor);
    return images.view();
  }, { noIdempotency: true });

  // Open project: plan a finished task (or the main checkout), start it, and control what runs (launch/service.ts).
  const { launch } = runtime;
  add('GET', '/api/projects/:projectId/launch', ({ params }) => launch.overview(params.projectId!));
  add('POST', '/api/projects/:projectId/launch/plan', ({ params, body }) => {
    projects.get(params.projectId!);
    const input = parse(schemas.launchPlan, body);
    return launch.plan(params.projectId!, input.target, input.choices ?? {});
  });
  // 202: the environment is `preparing` when this answers; the steps and services go on in the background.
  add('POST', '/api/projects/:projectId/launch/start', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    const input = parse(schemas.launchStart, body);
    return launch.start(params.projectId!, input.target, input.choices ?? {}, actor, input.commitMessage, input.planDigest);
  }, { status: 202 });
  // A project without a usable recipe: an agent makes it openable in an Agent Hub task (spec 4.2); an open one is given again.
  add('PUT', '/api/projects/:projectId/launch/port', ({ params, body, actor }) => launch.setPort(params.projectId!, parse(schemas.launchPort, body).port, actor));
  add('POST', '/api/projects/:projectId/launch/setup', ({ params, actor }) => launch.startSetup(params.projectId!, actor));
  add('GET', '/api/projects/:projectId/launch/recipe', ({ params }) => launch.recipe(params.projectId!));
  // The body is the recipe itself; the recipe's own validation refuses a destructive command and says which.
  add('PUT', '/api/projects/:projectId/launch/recipe', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    return launch.saveRecipe(params.projectId!, body, actor);
  });
  add('POST', '/api/projects/:projectId/launch/recipe/detect', ({ params }) => ({ recipe: launch.detectNow(params.projectId!) }));
  // Installs the missing programs a plan names, from Orqestria's known list; the dialog polls the job.
  add('POST', '/api/launch/tools/install', ({ body }) => runtime.tools.start(parse(schemas.toolInstall, body).programs));
  // The person shows where a program installed as an app is: a copy the plan listed, or the Mac's own dialog.
  add('POST', '/api/launch/programs/show', async ({ body }) => {
    const { name, path } = parse(schemas.programShow, body);
    return { path: await runtime.showProgram(name, path) };
  });
  add('GET', '/api/launch/tools/install', () => {
    const job = runtime.tools.get();
    if (!job) throw new DomainError('not_found', m.srv_launch_tools_no_install());
    return job;
  });
  add('POST', '/api/launch/environments/:environmentId/retry', ({ params, actor }) => launch.retry(params.environmentId!, actor));
  add('POST', '/api/launch/environments/:environmentId/skip', ({ params, actor }) => launch.skip(params.environmentId!, actor));
  add('POST', '/api/launch/environments/:environmentId/stop', ({ params, actor }) => launch.stopEnvironment(params.environmentId!, actor));
  add('POST', '/api/launch/environments/:environmentId/restart', ({ params, actor }) => launch.restart(params.environmentId!, actor));
  add('POST', '/api/launch/environments/:environmentId/send-back', ({ params, actor }) => launch.sendBack(params.environmentId!, actor));
  add('GET', '/api/launch/environments/:environmentId/log', ({ params, query }) => ({ text: launch.log(params.environmentId!, parse(id, query.get('tab') ?? 'setup')) }));
  // Publish: the wizard, the plans and runs, the CLI and its sign-in (publish/http.ts).
  publishRoutes(runtime, add);
  projectStatusRoutes(runtime, add);
  goLiveRoutes(runtime, add);
  roadmapRoutes(runtime, add);
  projectReviewRoutes(runtime, add);
  moodboardRoutes(runtime, add);

  // With the kinds it is ranked by, its own or its shipped role's, for the editor to show.
  const withKinds = (agent: Agent) => ({ ...agent, effectiveRoleKinds: agentRoleKinds(agent) });
  add('GET', '/api/agents', () => agents.list().map(withKinds));
  add('POST', '/api/agents/seed', ({ actor }) => {
    if (agents.list().length) return agents.list();
    return seedDefaultTeam({ db: runtime.db, agents, skills, settings: runtime.settings }, actor);
  });
  const agentModels = (provider: ProviderId) => providers.models(provider);
  const checkModelSettings = async (input: Parameters<typeof checkAgentEffort>[0]) => {
    if (input.modelSelection === 'manual') {
      const health = (await providers.get()).find((entry) => entry.provider === input.provider);
      if (!health?.installed || health.auth.state !== 'logged_in') {
        throw new DomainError('validation_error', m.srv_model_policy_catalog_unavailable({ provider: input.provider }));
      }
    }
    await checkAgentEffort(input, agentModels);
  };
  /** A new agent whose body names no fallback engines gets the other CLIs' default engines; an explicit list, empty or not, stays. */
  const withFallbackEngines = <T extends { provider: ProviderId; fallbackEngines?: Engine[] }>(input: T): T => ({ ...input, fallbackEngines: input.fallbackEngines ?? defaultFallbackEngines(input.provider) });
  add('POST', '/api/agents', async ({ body, actor }) => {
    const input = parse(schemas.createAgent, body);
    // Only what the person named is checked: the default engines are the CLIs' own choice.
    await checkModelSettings(input);
    if (input.modelSelection && input.fallbackEngines) await checkAgentEffort({ provider: input.provider, fallbackEngines: input.fallbackEngines }, agentModels);
    return withKinds(agents.create(withFallbackEngines(input), actor));
  }, { status: 201 });
  add('POST', '/api/agents/identity-preview', ({ body }) => {
    const input = parse(schemas.identityPreview, body);
    return { text: agentIdentity({ name: input.name, role: input.role, persona: input.persona ?? {} }) };
  });
  add('DELETE', '/api/agents/:agentId', ({ params, actor }) => {
    agents.remove(params.agentId!, actor);
    return { removed: true };
  });
  add('PATCH', '/api/agents/:agentId', async ({ params, body, actor }) => {
    const patch = parse(schemas.updateAgent, body);
    if (patch.fallbackEngines) await checkAgentEffort({ provider: patch.provider ?? agents.get(params.agentId!).provider, fallbackEngines: patch.fallbackEngines }, agentModels);
    // The agent as the change leaves it: a new model may not take the level it keeps.
    if (patch.modelSelection !== undefined || patch.provider !== undefined || patch.preferredModel !== undefined || patch.preferredEffort !== undefined || patch.fallbackEngines !== undefined) {
      await checkModelSettings(patched(agents.get(params.agentId!), patch));
    }
    return withKinds(agents.update(params.agentId!, patch, actor));
  });
  // An agent picture: the body is the picture itself; the reply is the URL for avatarUrl.
  add('POST', '/api/agents/avatar', async ({ req }) => runtime.avatars.save(await readBinary(req, MAX_AVATAR_BYTES)), { raw: true, status: 201 });

  // Agent Hub: Cortex or one agent answers read-only and may propose work items.
  // Attachments: the upload body is the file itself; its name comes percent-encoded in a header.
  const uploadedFile = async (req: IncomingMessage) => {
    const header = req.headers['x-orqestria-filename'];
    let name = 'file';
    if (typeof header === 'string' && header) {
      try {
        name = decodeURIComponent(header);
      } catch {
        name = header;
      }
    }
    const mime = (req.headers['content-type'] ?? '').split(';')[0]!.trim();
    return { name, mime, bytes: await readBinary(req, MAX_ATTACHMENT_BYTES) };
  };
  add('POST', '/api/project-intakes/:intakeId/attachments', async ({ req, params, actor }) => runtime.projectIntake.attach(params.intakeId!, actor, await uploadedFile(req)), { raw: true, status: 201 });
  add('POST', '/api/projects/:projectId/attachments', async ({ req, params, query, actor }) => {
    const workItemId = query.get('workItemId');
    return runtime.attachments.upload(params.projectId!, {
      ...await uploadedFile(req),
      ...(workItemId ? { workItemId: parse(id, workItemId) } : {}),
      forWorkItem: query.get('for') === 'work-item',
    }, actor);
  }, { raw: true, status: 201 });
  add('GET', '/api/attachments/:attachmentId', ({ params }) => runtime.attachments.get(params.attachmentId!));
  // The bytes for thumbnails, previews and downloads. Only pictures and PDFs are typed as what they
  // are; everything else is a download, so nothing the person attached can run as a page.
  add('GET', '/api/attachments/:attachmentId/content', async ({ res, params, query }) => {
    const { attachment, bytes } = await runtime.attachments.content(params.attachmentId!);
    const viewable = attachment.kind === 'image' || attachment.kind === 'pdf';
    res.writeHead(200, {
      'Content-Type': viewable ? attachment.mime : 'application/octet-stream',
      'Content-Length': String(bytes.length),
      'Content-Disposition': `${viewable && query.get('download') !== '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      'Cache-Control': 'private, max-age=3600',
    });
    res.end(bytes);
  }, { stream: true });
  add('DELETE', '/api/attachments/:attachmentId', ({ params }) => runtime.attachments.discard(params.attachmentId!));
  add('GET', '/api/work-items/:workItemId/attachments', ({ params }) => {
    workItems.get(params.workItemId!);
    return runtime.attachments.forOwner('work_item', params.workItemId!);
  });
  add('POST', '/api/work-items/:workItemId/attachments', ({ params, body, actor }) => runtime.attachments.adopt(params.workItemId!, parse(schemas.adoptAttachments, body).attachmentIds, actor));
  add('DELETE', '/api/work-items/:workItemId/attachments/:attachmentId', ({ params, actor }) => runtime.attachments.detachFromWorkItem(params.workItemId!, params.attachmentId!, actor));
  // Screenshots the Preview phase took of the work item's dev server, newest preview first.
  add('GET', '/api/work-items/:workItemId/previews', ({ params }) => {
    workItems.get(params.workItemId!);
    return runtime.previews.list(params.workItemId!);
  });

  add('GET', '/api/chat/cortex', () => runtime.chat.cortex());
  add('GET', '/api/projects/:projectId/chat', ({ params }) => runtime.chat.list(params.projectId!));
  add('POST', '/api/projects/:projectId/chat', ({ params, body, actor }) => runtime.chat.send(params.projectId!, stripUndefined(parse(schemas.chatMessage, body)), actor), { status: 201 });
  add('GET', '/api/chat/:conversationId', ({ params }) => {
    const data = runtime.chat.get(params.conversationId!);
    return {
      ...data,
      tasks: data.tasks.map((t) => {
        if (t.question?.kind !== 'unblock' || !t.question.workItemId || t.question.block) return t;
        const run = orchestrator.latestRun(t.question.workItemId);
        return run?.state === 'blocked' && run.blockedDetail ? { ...t, question: { ...t.question, block: run.blockedDetail } } : t;
      }),
    };
  });
  add('POST', '/api/chat-messages/:messageId/plan', ({ params, body, actor }) => runtime.chat.planNextStep(params.messageId!, actor, parse(schemas.nextStepPlan, body ?? {}).autonomy));
  add('DELETE', '/api/chat/:conversationId', ({ params, actor }) => runtime.chat.remove(params.conversationId!, actor));
  add('POST', '/api/chat-tasks/:taskId/choose', ({ params, body, actor }) => runtime.chat.choose(params.taskId!, parse(schemas.taskChoice, body).autonomy, actor));
  add('POST', '/api/chat-tasks/:taskId/answer', ({ params, body, actor }) => {
    const { answer, ...options } = parse(schemas.taskAnswer, body);
    return runtime.chat.answer(params.taskId!, answer, actor, options);
  });
  add('POST', '/api/chat-tasks/:taskId/unblock', ({ params, body, actor }) => { const input = parse(schemas.taskUnblock, body); return runtime.chat.unblock(params.taskId!, input.choice, actor, { expectedRecovery: input.expectedRecovery, requireReference: true }); });
  add('POST', '/api/chat-tasks/:taskId/dismiss', ({ params, actor }) => runtime.chat.dismiss(params.taskId!, actor));
  add('POST', '/api/chat-tasks/:taskId/cancel', ({ params, actor }) => runtime.chat.cancelTask(params.taskId!, actor));
  add('POST', '/api/chat-tasks/:taskId/continue', ({ params, actor }) => runtime.chat.continueTask(params.taskId!, actor));
  add('POST', '/api/chat-tasks/:taskId/recovery/undo', ({ params, body, actor }) => { const input = parse(schemas.taskUndoRecovery, body); return runtime.chat.undoRecoveryStep(params.taskId!, input.checkpointEventId, actor); });
  add('GET', '/api/projects/:projectId/hub-settings', async ({ params }) => {
    const project = projects.get(params.projectId!);
    return { settings: runtime.chat.hubSettings(project.id), defaults: HUB_TASK_DEFAULTS, limits: HUB_TASK_LIMITS, branches: await projectBranches(project.repoPath, project.defaultBranch) };
  });
  add('PATCH', '/api/projects/:projectId/hub-settings', ({ params, body, actor }) => runtime.chat.updateHubSettings(params.projectId!, stripUndefined(parse(schemas.hubSettings, body)), actor));
  add('POST', '/api/chat-messages/:messageId/cancel', ({ params, actor }) => runtime.chat.cancel(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/push', ({ params, actor }) => runtime.chat.pushQueued(params.messageId!, actor));
  add('POST', '/api/chat/:conversationId/queue-order', ({ params, body, actor }) => {
    const input = parse(z.object({ messageIds: z.array(id).min(1).max(100) }).strict(), body);
    return { messages: runtime.chat.reorderQueued(params.conversationId!, input.messageIds, actor) };
  });
  add('POST', '/api/chat-messages/:messageId/finish-round', ({ params, actor }) => runtime.chat.finishRound(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/proposals', ({ params, actor }) => runtime.chat.createAllProposals(params.messageId!, actor), { status: 201 });
  add('POST', '/api/chat-messages/:messageId/proposals/:index', ({ params, actor }) => {
    const index = Number(params.index);
    if (!Number.isInteger(index) || index < 0) throw new DomainError('validation_error', m.srv_core_invalid_proposal_index());
    return runtime.chat.createProposal(params.messageId!, index, actor);
  }, { status: 201 });
  // The agent Cortex proposed, as the person left it on the card or in the editor.
  add('POST', '/api/chat-messages/:messageId/agent', async ({ params, body, actor }) => {
    const input = parse(schemas.agentFromProposal, body);
    await checkAgentEffort(input.agent, agentModels);
    return runtime.chat.createAgentFromProposal(params.messageId!, { ...input, agent: withFallbackEngines(input.agent) }, actor);
  }, { status: 201 });
  add('POST', '/api/chat-messages/:messageId/agent/apply', ({ params, body, actor }) => { const input = parse(z.object({ approvalHash: z.string().length(64) }).strict(), body ?? {}); return runtime.chat.applyAgentProposal(params.messageId!, actor, input.approvalHash); });
  add('POST', '/api/chat-messages/:messageId/agent/dismiss', ({ params, actor }) => runtime.chat.dismissAgentProposal(params.messageId!, actor));
  // A teammate off in the project, proposed for a framework no active agent covers (TEAM FIT).
  add('POST', '/api/chat-messages/:messageId/agent/activate', ({ params, actor }) => runtime.chat.activateProposedAgent(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/launch-recipe', ({ params, actor }) => runtime.chat.applyLaunchRecipeProposal(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/launch-recipe/dismiss', ({ params, actor }) => runtime.chat.dismissLaunchRecipeProposal(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/workflow', ({ params, actor }) => runtime.chat.applyWorkflowProposal(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/workflow/dismiss', ({ params, actor }) => runtime.chat.dismissWorkflowProposal(params.messageId!, actor));
  // A Dynamic or Board change an agent asked for without the lead's mandate: the person applies or dismisses it.
  add('POST', '/api/chat-messages/:messageId/settings', ({ params, body, actor }) => runtime.chat.applySettingsProposal(params.messageId!, actor, parse(settingsProposalAcknowledgementSchema, body ?? {})));
  add('POST', '/api/chat-messages/:messageId/settings/dismiss', ({ params, actor }) => runtime.chat.dismissSettingsProposal(params.messageId!, actor));
  add('POST', '/api/chat-messages/:messageId/learn/apply', ({ params, body, actor }) => {
    const input = parse(z.object({ approvalHash: z.string().length(64), target: z.unknown().optional(), scope: z.enum(['project', 'team']).optional() }).strict(), body ?? {});
    return runtime.chat.applyLearnProposal(params.messageId!, stripUndefined(input) as { approvalHash: string; target?: never; scope?: 'project' | 'team' }, actor);
  });
  add('POST', '/api/chat-messages/:messageId/learn/dismiss', ({ params, actor }) => runtime.chat.dismissLearnProposal(params.messageId!, actor));
  add('POST', '/api/mcp', ({ body, actor }) => handleInternalMcpRequest(runtime, body, actor) ?? { ok: true }, { noIdempotency: true });

  add('GET', '/api/events', ({ query }) => {
    const projectId = query.get('projectId') ?? undefined;
    return events.readAfter({
      after: Number(query.get('after') ?? 0) || 0,
      limit: Number(query.get('limit') ?? 500) || 500,
      ...(projectId ? { projectId } : {}),
    });
  });
  add('GET', '/api/events/stream', (ctx) => streamEvents(runtime, ctx), { stream: true });

  add('GET', '/api/providers/health', ({ query }) => providers.get(query.get('refresh') === '1'));

  // The first-launch setup assistant.
  const setupProviderParam = (value: string | undefined) => parse(setupProviderId, value);
  add('GET', '/api/setup', ({ query }) => query.get('view') === 'welcome' ? runtime.setup.welcome() : runtime.setup.state());
  add('POST', '/api/setup/install', ({ body }) => runtime.setup.install(parse(schemas.setupProvider, body).provider));
  add('GET', '/api/setup/install/:provider', ({ params }) => {
    const job = runtime.setup.installJob(setupProviderParam(params.provider));
    if (!job) throw new DomainError('not_found', m.srv_setup_no_install());
    return job;
  });
  add('POST', '/api/setup/sign-in', ({ body }) => runtime.setup.signIn(parse(schemas.setupProvider, body).provider));
  add('POST', '/api/setup/git', () => runtime.setup.installGit());
  add('GET', '/api/setup/environment', () => runtime.setup.environment());
  add('POST', '/api/setup/environment/install', () => runtime.setup.startEnvironment('install'));
  add('POST', '/api/setup/environment/repair', () => runtime.setup.startEnvironment('repair'));
  add('GET', '/api/setup/providers/:provider', ({ params }) => runtime.setup.probe(setupProviderParam(params.provider)));
  add('POST', '/api/setup/folder', ({ body }) => runtime.setup.folder(parse(schemas.setupFolder, body).path));
  // Answers when the person has chosen or cancelled, however long the dialog stays open.
  add('POST', '/api/setup/choose-folder', ({ body }) => runtime.setup.chooseFolder(parse(schemas.setupChooseFolder, body ?? {}).start));
  add('POST', '/api/setup/project', ({ body, actor }) => runtime.setup.createProject(stripUndefined(parse(schemas.setupProject, body)) as CreateProjectInput, actor), { status: 201 });
  add('POST', '/api/setup/team', ({ actor }) => runtime.setup.prepareTeam(actor));
  add('POST', '/api/setup/complete', ({ actor }) => runtime.setup.complete(actor));
  add('GET', '/api/providers/:providerId/models', ({ params, query }) => providers.models(params.providerId!, query.get('refresh') === '1'));
  add('POST', '/api/providers/:providerId/quota/refresh', async ({ params }) => {
    const provider = params.providerId!;
    if (!Object.hasOwn(adapters, provider)) throw new DomainError('not_found', m.srv_core_unknown_provider({ provider }));
    return { quota: await runtime.quota.refresh(provider as ProviderId) };
  });
  // A person pauses a CLI by hand, or resumes it: the work waiting for it goes on.
  add('POST', '/api/providers/:providerId/pause', ({ params, body, actor }) => {
    const provider = params.providerId!;
    if (!Object.hasOwn(adapters, provider)) throw new DomainError('not_found', m.srv_core_unknown_provider({ provider }));
    runtime.monitor.setPaused(provider as ProviderId, parse(schemas.providerPause, body).paused, actor);
    return { paused: runtime.monitor.paused(provider) };
  });
  add('GET', '/api/providers/usage', ({ query }) => {
    const days = Math.min(Math.max(Number(query.get('days') ?? 7) || 7, 1), 90);
    return { days, usage: runtime.monitor.usage(days), status: runtime.monitor.status() };
  });

  // Reliability and settings
  add('GET', '/api/system', () => {
    const health = runtime.providers.latest();
    const v = runtimeVersion();
    return {
      version: v.version,
      versionLabel: v.label,
      commit: v.commit,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      uptimeSeconds: Math.round(process.uptime()),
      pid: process.pid,
      home: runtime.config.home,
      dbBytes: runtime.maintenance.dbBytes(),
      integrity: runtime.maintenance.lastIntegrity() ?? runtime.maintenance.checkIntegrity(),
      backups: runtime.maintenance.backups(),
      backend: runtime.backend.name,
      providers: runtime.monitor.status().map((s) => ({ ...s, cli: cliReadiness(health, s.provider), frugal: runtime.engines.frugal(s.provider as ProviderId) })),
      settings: runtime.settings.all(),
      // For a failed reply's report: the runtime's own system (inside WSL on Windows) and each CLI's version.
      host: { os: `${osType()} ${osRelease()}`, clis: Object.fromEntries((health ?? []).map((h) => [h.provider, h.version ?? null])) },
    };
  });
  // The Mac app's shell asks this with the data folder's token: the language for its menus, and
  // whether agents work before it quits or installs (shellNotifier.ts).
  add('GET', '/api/shell/activity', () => shellActivity(runtime));
  add('GET', '/api/browser/sessions', () => runtime.browser.activity());
  add('GET', '/api/browser/sessions/:sessionId/preview', ({ params }) => runtime.browser.previewSession(params.sessionId!));
  add('POST', '/api/browser/sessions/:sessionId/show', async ({ params }) => {
    await runtime.browser.showSession(params.sessionId!);
    return {};
  });
  add('GET', '/api/shell/state', () => {
    const { running, waiting } = runtime.monitor.agentSlots();
    // The anonymous id goes to the shell only once the person lets errors be reported (packages/mac/src/errorReports.ts).
    const reports = runtime.settings.get('errors.report');
    return { locale: runtime.notices.savedLocale(), agents: { running, waiting }, errorReports: { enabled: reports, installationId: reports ? runtime.learning.installationId() : null } };
  });
  add('GET', '/api/updates', () => runtime.updates.state());
  // The agent CLIs' updates (cliUpdate/service.ts); reachable as GET /api/setup is.
  add('GET', '/api/cli-updates', () => runtime.cliUpdatesState());
  add('POST', '/api/updates/check', () => runtime.updates.check());
  // A locked Mac reads the status file soon, so a clock moved forward is put right without waiting hours.
  add('GET', '/api/licence', async () => {
    await runtime.licence.refreshIfBlocked();
    return runtime.licence.state();
  });
  // A long key (licence keys design) is checked here; a code goes to the account server, which signs a licence for this Mac.
  add('POST', '/api/licence', async ({ body }) => {
    const input = parse(schemas.licence, body);
    if ('key' in input) {
      await runtime.licence.refreshSoon();
      return runtime.licence.activate(input.key);
    }
    return runtime.licence.install(await runtime.licenceAccount.activate(input.code, input.accepted));
  });
  add('POST', '/api/licence/move', async ({ body }) => {
    const input = parse(schemas.licenceMove, body);
    return runtime.licence.install(await runtime.licenceAccount.move(input.code, input.fromDeviceId, input.accepted));
  });
  add('GET', '/api/licence/offer', () => runtime.licenceAccount.offer());
  // The licence-protection security state: the neutral notice and the recorded incidents (licence/protection.ts).
  add('GET', '/api/licence/security', () => runtime.protection.securityState());
  add('GET', '/api/system/load', () => ({ ...runtime.load.status(), agents: runtime.monitor.agentSlots() }));
  add('POST', '/api/system/backup', ({ actor }) => runtime.maintenance.backup(actor), { status: 201 });
  add('POST', '/api/system/integrity', () => runtime.maintenance.checkIntegrity());
  add('GET', '/api/settings', () => runtime.settings.all());
  add('PATCH', '/api/settings', ({ body, actor }) => {
    const patch = parse(z.record(z.string(), z.union([z.number(), z.boolean()])), body);
    const internal = Object.keys(patch).find((key) => INTERNAL_SETTINGS.has(key));
    if (internal !== undefined) throw new DomainError('validation_error', m.srv_core_setting_internal({ key: internal }));
    // Context7's settings change through its own route, which also sets Antigravity up (or takes it back) for them.
    const context7Key = Object.keys(patch).find((key) => key.startsWith('context7.'));
    if (context7Key !== undefined) throw new DomainError('validation_error', m.srv_mcp_context7_settings_route({ key: context7Key }));
    // Images' switch changes through its own route too, which answers with whether Codex can make pictures.
    if (Object.keys(patch).some((key) => key.startsWith('images.'))) throw new DomainError('validation_error', m.srv_mcp_images_settings_route());
    if (Object.keys(patch).some((key) => key.startsWith('documents.'))) throw new DomainError('validation_error', m.srv_documents_settings());
    return runtime.settings.update(patch, actor);
  });
  // macOS notices (notices.ts): a test notice, macOS's permission request, System Settings › Notifications.
  // The agents' browser (browser/service.ts): whether Chrome is there, the person's own window, the
  // waits that hand a tab to the person, and the site sign-ins an agent may type without seeing a password or a key.
  add('GET', '/api/browser/status', () => runtime.browser.status());
  add('POST', '/api/browser/open', async () => {
    await runtime.browser.openWindow();
    return {};
  });
  add('GET', '/api/browser/waits', ({ query }) => runtime.browser.waits.list(query.get('projectId') ?? ''));
  add('GET', '/api/browser/login-requests', ({ query }) => ({
    requests: runtime.browser.listLoginRequests(query.get('projectId') ?? '', query.get('conversationId') || undefined),
  }));
  add('POST', '/api/browser/waits/:waitId/answer', ({ params, body }) => {
    runtime.browser.answer(params.waitId!, parse(schemas.browserWaitAnswer, body).answer);
    return {};
  });
  add('POST', '/api/browser/waits/:waitId/show', async ({ params }) => {
    await runtime.browser.show(params.waitId!);
    return {};
  });
  add('GET', '/api/browser/passwords', () => ({ names: runtime.browser.secrets.names(), logins: runtime.browser.secrets.list() }));
  add('PUT', '/api/browser/passwords/:name', ({ params, body, actor }) => {
    const name = decodeURIComponent(params.name!);
    const { value, ...rest } = parse(schemas.browserPassword, body);
    runtime.browser.secrets.save(name, { ...rest, ...(value === undefined ? {} : { password: value }) });
    for (const project of projects.list()) {
      if (runtime.browser.listLoginRequests(project.id).some((r) => r.name === name)) {
        events.append({ projectId: project.id, type: 'browser.login_saved', payload: { name }, actor });
      }
    }
    return {};
  }, { noIdempotency: true });
  add('DELETE', '/api/browser/passwords/:name', ({ params }) => {
    runtime.browser.secrets.remove(decodeURIComponent(params.name!));
    return {};
  });
  // Project keys (projectKeys.ts): names only out; a value goes in and never comes back.
  add('GET', '/api/projects/:projectId/keys', ({ params }) => {
    projects.get(params.projectId!);
    return { names: runtime.projectKeys.names(params.projectId!) };
  });
  add('PUT', '/api/projects/:projectId/keys/:name', ({ params, body, actor }) => {
    projects.get(params.projectId!);
    runtime.projectKeys.set(params.projectId!, decodeURIComponent(params.name!), parse(schemas.projectKey, body).value);
    // A run that waited for this key goes on (orchestrator.ts resumeForKeys).
    orchestrator.resumeForKeys(params.projectId!, actor);
    return {};
  });
  add('DELETE', '/api/projects/:projectId/keys/:name', ({ params }) => {
    projects.get(params.projectId!);
    runtime.projectKeys.remove(params.projectId!, decodeURIComponent(params.name!));
    return {};
  });
  // The notification center (the bell): every project's notices, newest first, and their read state.
  add('GET', '/api/notices', ({ query }) => {
    const parsed = parse(z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).optional() }).strict(), Object.fromEntries(query));
    return runtime.notices.inbox.page(parsed);
  });
  add('POST', '/api/notices/:id/read', ({ params }) => {
    const id = parse(z.coerce.number().int().positive(), params.id);
    return { read: runtime.notices.inbox.markRead(id), unread: runtime.notices.inbox.unread() };
  });
  add('POST', '/api/notices/read-all', ({ body }) => {
    const { through } = parse(z.object({ through: z.number().int().positive().optional() }).strict(), body ?? {});
    return { marked: runtime.notices.inbox.markAllRead(through), unread: runtime.notices.inbox.unread() };
  });
  // The person's answer to a known limit of a project's environment (learning/knownLimits.ts): they fixed it, or it stays.
  add('POST', '/api/projects/:projectId/known-limits/:limitId/answer', ({ params, body, actor }) => {
    const limitId = parse(z.string().regex(/^K\d{1,6}$/), params.limitId);
    const { answer } = parse(z.object({ answer: z.enum(['fixed', 'keep']) }).strict(), body);
    const project = projects.get(params.projectId!);
    const answered = answerLimit({ db: runtime.db, knowledge: runtime.knowledge }, { projectId: project.id, limitId, answer, actor, locale: runtime.notices.locale() });
    if (answered) runtime.events.append({ projectId: project.id, type: 'learning.limit_answered', payload: { limitId, answer }, actor });
    return { answered };
  });
  add('POST', '/api/notices/test', async () => ({ route: await runtime.notices.test() }));
  add('POST', '/api/notices/allow', async () => ({ route: await runtime.notices.allow() }));
  add('POST', '/api/notices/open-settings', async () => {
    await runtime.notices.openSettings();
    return {};
  });
  // A folder macOS kept from Orqestria: Privacy & Security › Files and Folders (folderAccess.ts).
  add('POST', '/api/system/privacy-settings', async () => {
    await runtime.openSystemSettings(PRIVACY_SETTINGS_URL);
    return {};
  });

  // Workflows (docs/superpowers/specs/2026-10-19-workflows-design.md "API") and the model levels they use.
  add('GET', '/api/workflows', ({ query }) => workflows.list({ archived: query.get('archived') === '1' }));
  add('GET', '/api/workflows/:key', ({ params }) => {
    const workflow = workflows.get(params.key!);
    return { ...workflow, ...workflows.check(workflow, workflow.key) };
  });
  add('POST', '/api/workflows', ({ body, actor }) => workflows.create(parse(schemas.createWorkflow, body), actor), { status: 201 });
  add('POST', '/api/workflows/:key/check', ({ params, body }) => {
    const { key } = workflows.get(params.key!);
    return workflows.check(parse(schemas.checkWorkflow, body) as WorkflowInput, key);
  });
  add('PUT', '/api/workflows/:key', ({ params, body, actor }) => {
    const { version, ...input } = parse(schemas.saveWorkflow, body);
    return workflows.save(params.key!, input as WorkflowInput, version, actor);
  });
  add('POST', '/api/workflows/:key/reset', ({ params, actor }) => workflows.reset(params.key!, actor));
  add('DELETE', '/api/workflows/:key', ({ params, actor }) => workflows.archive(params.key!, actor));
  add('GET', '/api/model-levels', () => workflows.modelLevels());
  add('PUT', '/api/model-levels', ({ body, actor }) => workflows.setModelLevels(parse(schemas.modelLevels, body), actor));

  // Security Intelligence: overview, central JSON feed, orchestrated data sources and remediation actions.
  add('GET', '/api/security', () => runtime.security.overview());
  add('GET', '/api/security/feed.json', () => runtime.security.feed());
  add('POST', '/api/security/sync', ({ actor }) => runtime.security.syncAndScan(actor), { noIdempotency: true });
  add('PUT', '/api/security/mode', ({ body, actor }) => {
    const parsed = parse(z.object({ mode: z.enum(SECURITY_MODES) }).strict(), body);
    runtime.security.setMode(parsed.mode, actor);
    return runtime.security.overview();
  });
  add('PUT', '/api/projects/:projectId/security-mode', ({ params, body, actor }) => {
    const parsed = parse(z.object({ mode: z.enum(SECURITY_MODES) }).strict(), body);
    runtime.security.setProjectMode(params.projectId!, parsed.mode, actor);
    return runtime.security.overview();
  });
  add('POST', '/api/security/sources', ({ body, actor }) => {
    const parsed = parse(z.object({ name: z.string().trim().min(1).max(160), url: z.string().trim().min(1).max(2000) }).strict(), body);
    return runtime.security.addSource(parsed, actor);
  }, { status: 201 });
  add('PATCH', '/api/security/sources/:id', ({ params, body, actor }) => {
    const parsed = parse(z.object({ enabled: z.boolean() }).strict(), body);
    return runtime.security.toggleSource(params.id!, parsed.enabled, actor);
  });
  add('DELETE', '/api/security/sources/:id', ({ params, actor }) => {
    runtime.security.removeSource(params.id!, actor);
    return { deleted: true };
  });
  add('POST', '/api/security/findings/:id/investigate', ({ params, actor }) => runtime.security.prepareFix(params.id!, actor));
  add('POST', '/api/security/findings/:id/approve', ({ params, actor }) => runtime.security.approveFinding(params.id!, actor));
  add('POST', '/api/security/findings/:id/dismiss', ({ params, actor }) => runtime.security.dismissFinding(params.id!, actor));
  add('POST', '/api/security/findings/:id/resolve', ({ params, actor }) => runtime.security.resolveFinding(params.id!, actor));

  const inflightKeys = new Map<string, Promise<void>>();
  const remoteChannelSecret = randomBytes(32).toString('base64url');
  // Phone access (remote/phone/gateway.ts) has its own channel and its own, wider boundary (scope.ts).
  const deviceChannelSecret = randomBytes(32).toString('base64url');
  let boundPort: number | null = null;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>(options.allowedOrigins ?? []);

  const server = createServer((req, res) => {
    // Messages rendered while the request runs follow its Accept-Language (locale.ts).
    void withRequestLocale(req.headers['accept-language'], () => handle(req, res)).catch((error: unknown) => {
      console.error('Unhandled request error', error);
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal_error', message: m.srv_core_internal_error() } });
      else res.end();
    });
  });
  // The Windows app's spare connections for the browser tunnel (browser/tunnel.ts): its host
  // channel token only, then the socket is a plain byte pipe to Chrome.
  server.on('upgrade', (req, socket, head) => {
    // Node drops its own error listener on an upgraded socket: a peer's reset would otherwise end the runtime.
    socket.on('error', () => socket.destroy());
    let allowed = false;
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      allowed = path === '/api/host-mcp/browser' && runtime.hostMcp.verifyDesktopToken(req.headers.authorization);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: orqestria-tunnel\r\nConnection: Upgrade\r\n\r\n');
    if (head.length) socket.unshift(head);
    runtime.browser.tunnel.attach(socket);
  });
  server.on('listening', () => {
    const { port } = server.address() as AddressInfo;
    allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(options.allowedOrigins ?? [])]);
    runtime.images.listening(port);
    runtime.documents.listening(port);
    runtime.mediaAccess.listening(port);
    runtime.browser.listening(port);
    runtime.dbhub.listening(port);
    runtime.publish.agent.listening(port);
    runtime.publish.hostingAgent.listening(port);
    runtime.roadmapAgent.listening(port);
    runtime.catalogAgent.listening(port);
    runtime.expert.listening(port);
    runtime.dynamicConfig.listening(port);
    runtime.phaseResult.listening(port);
    runtime.scheduledTaskAgent.listening(port);
    runtime.workStatusAgent.listening(port);
    runtime.applicationAgent.listening(port);
    boundPort = port;
    runtime.remote?.attachLocalBridge({
      getPort: () => boundPort,
      getOwnerToken: () => currentOwnerToken(),
      channelSecret: remoteChannelSecret,
      deviceChannelSecret,
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    // JSON and event-stream responses are never rendered or framed; the app page sets its own CSP.
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const hook = /^\/hooks\/sentry\/([A-Za-z0-9-]{1,64})$/.exec(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    if (hook) {
      if (req.method !== 'POST') return sendError(res, new DomainError('not_found', m.srv_core_no_such_route()));
      try {
        const raw = await readBody(req);
        const result = await runtime.sentry.handleWebhook(hook[1]!, req.headers, raw);
        sendJson(res, result.status, result.body);
      } catch (error) {
        sendError(res, error);
      }
      return;
    }
    if (!allowedHosts.has(req.headers.host ?? '')) {
      return sendError(res, new DomainError('forbidden', m.srv_core_unexpected_host()));
    }
    if (await serveCatalogStatusBridge(req, res, new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
      runtime.catalog, runtime.presence, { readBody, sendJson, sendError }, options.catalogStatusTestOrigins)) return;
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.has(origin)) return sendError(res, new DomainError('forbidden', m.srv_core_origin_not_allowed()));
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Orqestria-Actor, X-Orqestria-Filename, Last-Event-ID, MCP-Protocol-Version');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    currentOwnerToken();
    const deviceHeader = req.headers['x-orqestria-device-channel'];
    if (deviceHeader !== undefined) {
      const presented = typeof deviceHeader === 'string' ? Buffer.from(deviceHeader) : Buffer.alloc(0);
      const expected = Buffer.from(deviceChannelSecret);
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        return sendError(res, new DomainError('forbidden', m.srv_remote_forbidden()));
      }
      markRemoteRequest(req);
      if (!allowDeviceRequest(req.method ?? 'GET', url.pathname)) {
        return sendError(res, new DomainError('forbidden', m.srv_remote_forbidden()));
      }
    }
    const remoteHeader = req.headers['x-orqestria-remote-channel'];
    if (remoteHeader !== undefined) {
      const presented = typeof remoteHeader === 'string' ? Buffer.from(remoteHeader) : Buffer.alloc(0);
      const expected = Buffer.from(remoteChannelSecret);
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        return sendError(res, new DomainError('forbidden', m.srv_remote_forbidden()));
      }
      markRemoteRequest(req);
      if (!allowRemoteRequest(req.method ?? 'GET', url.pathname)) {
        return sendError(res, new DomainError('forbidden', m.srv_remote_forbidden()));
      }
    }
    if (url.pathname === '/api/external/mcp' || url.pathname === '/api/external/events') {
      try {
        externalAgents.authenticate(req.headers.authorization);
        if (url.pathname === '/api/external/events' && req.method === 'GET') {
          externalAgents.stream(req, res, url.searchParams);
          return;
        }
        if (url.pathname === '/api/external/mcp' && req.method === 'POST') {
          if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new DomainError('validation_error', m.srv_core_json_only());
          const version = req.headers['mcp-protocol-version'];
          if (version !== undefined && version !== '2025-03-26') throw new DomainError('validation_error', m.srv_core_invalid_request_body());
          const body = safeJson(await readBody(req, MAX_BODY));
          // The negotiated 2025-03-26 protocol supports JSON-RPC batches.
          if (Array.isArray(body) && body.length > 0 && body.length <= 50) {
            const responses = [];
            for (const message of body) {
              const response = await externalAgents.handle(message, req.headers.authorization);
              if (response !== null) responses.push(response);
            }
            if (responses.length) sendJson(res, 200, responses);
            else res.writeHead(202).end();
          } else {
            const response = await externalAgents.handle(body, req.headers.authorization);
            if (response === null) res.writeHead(202).end();
            else sendJson(res, 200, response);
          }
          return;
        }
        res.setHeader('Allow', url.pathname === '/api/external/mcp' ? 'POST' : 'GET');
        res.writeHead(405).end();
      } catch (error) { sendError(res, error); }
      return;
    }
    if (url.pathname === '/owner-session' && req.method === 'GET') {
      const ticket = url.searchParams.get('ticket') ?? '';
      const grant = tickets.get(ticket);
      tickets.delete(ticket);
      if (!grant || grant.expires <= Date.now() || grant.epoch !== ownerEpoch) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
      // Cookies are shared across ports, including untrusted project previews.
      // Browser authority belongs to this exact origin and tab instead.
      const nonce = randomBytes(18).toString('base64');
      const scriptJson = (value: string): string => JSON.stringify(value).replaceAll('<', '\\u003c');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
      }).end(`<!doctype html><meta charset="utf-8"><title>Orqestria</title><p id="status"></p><script nonce="${nonce}">
        const status = document.getElementById('status');
        status.textContent = ${scriptJson(m.srv_ssh_pairing_open())};
        try { sessionStorage.setItem('orqestria.owner-token', ${scriptJson(currentOwnerToken())}); location.replace('/app/' + location.hash); }
        catch { status.textContent = ${scriptJson(m.srv_ssh_pairing_failed())}; }
      </script>`);
      return;
    }
    // The image tools of an agent run: its own token, never the person's, so this path skips the API token below.
    if (url.pathname === IMAGES_MCP_PATH) return serveImagesMcp(runtime, req, res);
    if (url.pathname === MEDIA_MCP_PATH) return serveMediaMcp(runtime, req, res);
    if (url.pathname === DOCUMENTS_MCP_PATH) return serveDocumentsMcp(runtime, req, res);
    if (url.pathname === BROWSER_MCP_PATH) return serveBrowserMcp(runtime, req, res);
    if (url.pathname === DBHUB_MCP_PATH) return serveDBHubMcp(runtime, req, res);
    if (url.pathname === SSH_MCP_PATH) return serveSshMcp(runtime, req, res);
    if (url.pathname === PUBLISH_MCP_PATH) return servePublishMcp(runtime, req, res);
    if (url.pathname === ROADMAP_MCP_PATH) return serveRoadmapMcp(runtime, req, res);
    if (url.pathname === EXPERT_MCP_PATH) return serveDynamicMcp(runtime, req, res, true);
    if (url.pathname === DYNAMIC_CONFIG_MCP_PATH) return serveDynamicMcp(runtime, req, res, false);
    if (url.pathname === PHASE_RESULT_MCP_PATH) return servePhaseResultMcp(runtime, req, res);
    if (url.pathname === SCHEDULED_TASK_MCP_PATH) return serveScheduledTaskMcp(runtime, req, res);
    if (url.pathname === APPLICATION_MCP_PATH) return serveApplicationMcp(runtime, req, res);
    if (url.pathname === WORK_STATUS_MCP_PATH) return serveWorkStatusMcp(runtime, req, res);
    if (url.pathname === CATALOG_MCP_PATH) return serveCatalogMcp(runtime, req, res);
    if (url.pathname.startsWith('/api/host-mcp/') || url.pathname.startsWith('/api/mcp/host/')) {
      if (await runtime.hostMcp.handleHttpRequest(req, res)) return;
    }
    // Uploaded agent pictures, public like the built-in portraits: an <img> cannot send the token.
    if (url.pathname.startsWith('/avatars/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const picture = await runtime.avatars.read(url.pathname.slice('/avatars/'.length));
      if (!picture) return sendError(res, new DomainError('not_found', m.srv_core_no_such_route()));
      res.writeHead(200, {
        'Content-Type': picture.mime,
        'Content-Length': String(picture.bytes.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=31536000, immutable',
      }).end(req.method === 'HEAD' ? undefined : picture.bytes);
      return;
    }
    if (!url.pathname.startsWith('/api/') && options.uiDir && (req.method === 'GET' || req.method === 'HEAD')) {
      const authenticated = tokenMatches(currentOwnerToken(), req.headers.authorization);
      if (await serveStatic(res, options.uiDir, url.pathname, !runtime.publish.managedSsh || authenticated ? currentOwnerToken() : '')) return;
    }
    const match = findRoute(routes, req.method ?? 'GET', url.pathname);
    if (!match) return sendError(res, new DomainError('not_found', m.srv_core_no_such_route(), { reason: 'route_not_found' }));
    const { route, params } = match;

    const isHealth = route.method === 'GET' && url.pathname === '/api/health';
    if (!isHealth && !tokenMatches(currentOwnerToken(), req.headers.authorization)) {
      return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
    }
    const authenticatedEpoch = ownerEpoch;

    try {
      const isMutation = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE';
      const isOwnerControl =
        url.pathname === '/api/external-access' ||
        url.pathname === '/api/power' ||
        url.pathname === '/api/owner-session' ||
        url.pathname === '/api/remote' ||
        url.pathname.startsWith('/api/remote/') ||
        url.pathname === '/api/licence' ||
        url.pathname.startsWith('/api/licence/') ||
        url.pathname === '/api/updates/check' ||
        url.pathname.endsWith('/opened');
      // Off remains browsable and owner appliance controls stay operable; changing work cannot sneak past the runtime admission gate.
      if (isMutation && !isOwnerControl) runtime.power.assertEnabled();
      if (route.raw) {
        const actorHeader = req.headers['x-orqestria-actor'];
        const actor = typeof actorHeader === 'string' && /^[\w .:@-]{1,80}$/.test(actorHeader) ? actorHeader : 'user';
        const value = await route.handler({ req, res, params, query: url.searchParams, body: null, actor, idempotencyKey: undefined });
        sendJson(res, route.status ?? 200, value ?? null);
        return;
      }
      let rawBody = '';
      if (isMutation) {
        const type = req.headers['content-type'] ?? '';
        rawBody = await readBody(req, url.pathname.startsWith('/api/catalog/') ? 65 * 1024 * 1024 : MAX_BODY);
        if (rawBody && !type.startsWith('application/json')) {
          throw new DomainError('validation_error', m.srv_core_json_only());
        }
      }
      const body = rawBody ? safeJson(rawBody) : {};
      // Reading a slow request body must not keep a revoked owner token alive.
      if (!isHealth && !tokenMatches(currentOwnerToken(), req.headers.authorization)) {
        throw new DomainError('unauthorized', m.srv_core_unauthorized());
      }
      const actorHeader = req.headers['x-orqestria-actor'];
      const actor = typeof actorHeader === 'string' && /^[\w .:@-]{1,80}$/.test(actorHeader) ? actorHeader : 'user';
      const keyHeader = req.headers['idempotency-key'];
      const idempotencyKey = typeof keyHeader === 'string' && /^[\w:.-]{8,128}$/.test(keyHeader) ? keyHeader : undefined;
      const ctx: Context = { req, res, params, query: url.searchParams, body, actor, idempotencyKey };

      if (route.stream) {
        await route.handler(ctx);
        return;
      }
      if (isMutation && idempotencyKey && !route.noIdempotency) {
        await withIdempotency(runtime, inflightKeys, idempotencyKey, `${req.method} ${url.pathname}\n${rawBody}`, res, async () => {
          const value = await route.handler(ctx);
          return { status: route.status ?? 200, body: value ?? null };
        });
        return;
      }
      let value = await route.handler(ctx);
      // Only the setup response that caused rotation may replace owner authority.
      // Another request can synchronize the shared cache while setup probes the host.
      if (authenticatedEpoch !== runtime.publish.ownerTokenVersion &&
          req.method === 'POST' && /^\/api\/publish\/targets\/[^/]+\/(?:ssh|files|digitalocean)\/actions$/.test(url.pathname) &&
          typeof body === 'object' && body !== null && 'action' in body &&
          (body.action === 'generate_key' || (url.pathname.endsWith('/files/actions') && body.action === 'credential') || (url.pathname.endsWith('/digitalocean/actions') && ['oauth_start', 'credential'].includes(String(body.action)))) &&
          typeof value === 'object' && value !== null && 'reloadRequired' in value && value.reloadRequired === true) {
        value = { ...value, ownerSessionPath: ownerSessionPath() };
      }
      sendJson(res, route.status ?? 200, value ?? null);
    } catch (error) {
      sendError(res, error);
    }
  }

  server.once('close', () => { liveVoice.close(); externalAgents.close(); });
  return server;
}

function findRoute(routes: Route[], method: string, path: string): { route: Route; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.regex.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((key, i) => {
      params[key] = decodeURIComponent(m[i + 1] ?? '');
    });
    return { route, params };
  }
  return null;
}

async function withIdempotency(
  runtime: Runtime,
  inflight: Map<string, Promise<void>>,
  key: string,
  request: string,
  res: ServerResponse,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  while (inflight.has(key)) await inflight.get(key);
  let done!: () => void;
  inflight.set(key, new Promise<void>((resolve) => {
    done = resolve;
  }));
  try {
    const hash = createHash('sha256').update(request).digest('hex');
    const stored = runtime.db.prepare('SELECT request_hash, status, body FROM http_idempotency WHERE key = ?').get(key) as
      | { request_hash: string; status: number; body: string }
      | undefined;
    if (stored) {
      if (stored.request_hash !== hash) throw new DomainError('idempotency_conflict', m.srv_core_idempotency_conflict());
      res.setHeader('Idempotent-Replay', 'true');
      sendRaw(res, stored.status, stored.body);
      return;
    }
    const result = await run();
    const body = JSON.stringify(result.body);
    runtime.db.prepare('INSERT INTO http_idempotency (key, request_hash, status, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(key, hash, result.status, body, now());
    sendRaw(res, result.status, body);
  } finally {
    inflight.delete(key);
    done();
  }
}

/**
 * Server-sent events with replay: events after `Last-Event-ID` (or ?after=) are sent from the
 * database first, then live events, without gaps or duplicates.
 */
async function streamEvents(runtime: Runtime, ctx: Context): Promise<void> {
  const { req, res, query } = ctx;
  const projectId = query.get('projectId') ?? undefined;
  const lastHeader = req.headers['last-event-id'];
  let cursor = Number(typeof lastHeader === 'string' ? lastHeader : query.get('after') ?? 0) || 0;
  // The page that follows the events shows this language: the macOS notices are written in it.
  runtime.notices.rememberLocale(currentLocale());
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  const buffered: StoredEvent[] = [];
  let replaying = true;
  const send = (event: StoredEvent) => {
    if (event.id <= cursor) return;
    if (projectId && event.projectId !== projectId && !(event.projectId === null && GLOBAL_STREAM_EVENTS.has(event.type))) return;
    cursor = event.id;
    res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const unsubscribe = runtime.events.subscribe((event) => {
    if (replaying) buffered.push(event);
    else send(event);
  });
  // Live-only agent activity: no id line, so it never moves the replay cursor.
  const unsubscribeEphemeral = runtime.events.subscribeEphemeral((event) => {
    if (projectId && event.projectId !== projectId && event.type !== 'browser.activity') return;
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeEphemeral();
  });

  for (;;) {
    const batch = runtime.events.readAfter({ after: cursor, limit: 1000, ...(projectId ? { projectId, alsoGlobal: [...GLOBAL_STREAM_EVENTS] } : {}) });
    for (const event of batch) send(event);
    if (batch.length < 1000) break;
  }
  replaying = false;
  for (const event of buffered.splice(0)) send(event);
}

/**
 * `POST /api/mcp/images`: JSON-RPC for the image tools of one agent run. Only the token minted for a
 * live run opens it (never the person's API token), and it opens nothing but that run's tools. A reply
 * may take minutes; a caller that leaves does not stop what it asked for.
 *
 * A tool call answers as an event stream when the client takes one (MCP's streamable HTTP): the head
 * goes out at once, a comment line every HEARTBEAT_MS keeps the connection alive, and the answer comes
 * as one `message` event that ends it. An HTTP client that waits for the head, or for the next bytes,
 * no longer gives up after a few quiet minutes (Claude Code's, for one). Every other message, and a
 * client that takes only JSON, gets plain JSON.
 */
async function servePublishMcp(runtime:Runtime,req:IncomingMessage,res:ServerResponse):Promise<void>{
  const header=req.headers.authorization,token=header?.startsWith('Bearer ')?header.slice(7).trim():''; // i18n-ignore: auth scheme
  if(!runtime.publish.hostingAgent.contextFor(token))return sendError(res,new DomainError('unauthorized',m.srv_publish_agent_unauthorized()));
  if(req.method!=='POST'){res.writeHead(405,{Allow:'POST'}).end();return;}
  let message:unknown;
  try{message=JSON.parse(await readBody(req,128*1024));}catch(error){sendError(res,error instanceof DomainError?error:new DomainError('validation_error',m.srv_core_invalid_json()));return;}
  const context=runtime.publish.hostingAgent.contextFor(token);
  if(!context)return sendError(res,new DomainError('unauthorized',m.srv_publish_agent_unauthorized()));
  const call=typeof message==='object'&&message!==null&&(message as {method?:unknown}).method==='tools/call'&&(message as {id?:unknown}).id!==undefined;
  if(!call||!/\btext\/event-stream\b/i.test(req.headers.accept??'')){
    const answer=await runtime.publish.hostingAgent.handle(context,message);if(answer)sendJson(res,200,answer);else res.writeHead(202).end();return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.flushHeaders();
  const keepAlive=setInterval(()=>res.write(': keep-alive\n\n'),HEARTBEAT_MS);res.on('close',()=>clearInterval(keepAlive));
  try{const answer=await runtime.publish.hostingAgent.handle(context,message);if(!res.destroyed)res.end(answer?`event: message\ndata: ${JSON.stringify(answer)}\n\n`:undefined);}finally{clearInterval(keepAlive);}
}

async function serveSshMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const context = runtime.publish.agent.contextFor(header?.startsWith('Bearer ') ? header.slice(7).trim() : '');
  if (!context) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  let message: unknown;
  try { message = JSON.parse(await readBody(req)); }
  catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); return; }
  const call = typeof message === 'object' && message !== null && (message as { method?: unknown }).method === 'tools/call' && (message as { id?: unknown }).id !== undefined;
  const stream = call && /\btext\/event-stream\b/i.test(req.headers.accept ?? '');
  if (!stream) {
    const answer = await runtime.publish.agent.handle(context, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.flushHeaders();
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => clearInterval(keepAlive));
  try {
    const answer = await runtime.publish.agent.handle(context, message);
    if (!res.destroyed) res.end(answer ? `event: message\ndata: ${JSON.stringify(answer)}\n\n` : undefined);
  } finally { clearInterval(keepAlive); }
}

/** Short, synchronous Roadmap operations recheck the run capability after the body has arrived. */
async function serveRoadmapMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!runtime.roadmapAgent.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_roadmap_agent_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const ctx = runtime.roadmapAgent.contextFor(token);
    if (!ctx) throw new DomainError('unauthorized', m.srv_roadmap_agent_unauthorized());
    const answer = await runtime.roadmapAgent.handle(ctx, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
}

/** The recurring-task bearer authorizes only the bound live execution or primary reply. */
async function serveScheduledTaskMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!runtime.scheduledTaskAgent.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const answer = runtime.scheduledTaskAgent.handle(token, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
}

async function serveApplicationMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!runtime.applicationAgent.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const answer = await runtime.applicationAgent.handle(token, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
}

async function serveWorkStatusMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!runtime.workStatusAgent.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const answer = await runtime.workStatusAgent.handle(token, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
}

/** Long expert calls stream heartbeats and cancel the underlying read-only execution on disconnect. */
async function serveDynamicMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse, expert: boolean): Promise<void> {
  const header=req.headers.authorization;
  const token=header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: protocol header
  const broker=expert ? runtime.expert : runtime.dynamicConfig;
  if(!broker.contextFor(token)) return sendError(res,new DomainError('unauthorized',m.srv_core_unauthorized()));
  if(req.method!=='POST'){res.writeHead(405,{Allow:'POST'}).end();return;}
  const controller=new AbortController();
  const disconnect=()=>controller.abort();
  req.once('aborted',disconnect);res.once('close',disconnect);
  let keepAlive:ReturnType<typeof setInterval>|undefined;
  try {
    const message:unknown=JSON.parse(await readBody(req,256*1024));
    let answer;
    if(expert){
      const ctx=runtime.expert.contextFor(token);if(!ctx)throw new DomainError('unauthorized',m.srv_core_unauthorized());
      const call=typeof message==='object'&&message!==null&&(message as {method?:unknown}).method==='tools/call'&&(message as {id?:unknown}).id!==undefined;
      if(!call||!/\btext\/event-stream\b/i.test(req.headers.accept??'')){
        answer=await runtime.expert.handle(ctx,message,{signal:controller.signal});
        if(answer)sendJson(res,200,answer);else res.writeHead(202).end();
        return;
      }
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive'});
      res.flushHeaders();keepAlive=setInterval(()=>{if(!res.destroyed)res.write(': keepalive\n\n');},15_000);
      answer=await runtime.expert.handle(ctx,message,{signal:controller.signal});
      if(!res.destroyed)res.end(answer ? `event: message\ndata: ${JSON.stringify(answer)}\n\n` : undefined);
    } else {
      const ctx=runtime.dynamicConfig.contextFor(token);if(!ctx)throw new DomainError('unauthorized',m.srv_core_unauthorized());
      answer=await runtime.dynamicConfig.handle(ctx,message);
      if(answer)sendJson(res,200,answer);else res.writeHead(202).end();
    }
  }catch(error){if(!res.headersSent)sendError(res,error instanceof DomainError?error:new DomainError('validation_error',m.srv_core_invalid_json()));else if(!res.destroyed)res.end();}
  finally{if(keepAlive)clearInterval(keepAlive);req.off('aborted',disconnect);res.off('close',disconnect);}
}

async function servePhaseResultMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: protocol header
  const ctx = runtime.phaseResult.contextFor(token);
  if (!ctx) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const current = runtime.phaseResult.contextFor(token);
    if (!current) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
    const answer = await runtime.phaseResult.handle(current, message);
    if (answer) sendJson(res, 200, answer);
    else res.writeHead(202).end();
  } catch (error) {
    if (!res.headersSent) sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json()));
    else if (!res.destroyed) res.end();
  }
}

/** DBHub uses a run token; owner API credentials never open the agent endpoint. */
async function serveDBHubMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: protocol scheme
  if (!runtime.dbhub.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  const controller = new AbortController();
  const disconnect = () => { if (!res.writableEnded) controller.abort(); };
  res.on('close', disconnect);
  try {
    const message: unknown = JSON.parse(await readBody(req, 64 * 1024));
    const answer = await runtime.dbhub.handle(token, message, controller.signal);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
  finally { res.off('close', disconnect); }
}

/** Catalog operations recheck the run capability after the body has arrived. */
async function serveCatalogMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!runtime.catalogAgent.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  try {
    const message: unknown = JSON.parse(await readBody(req, 256 * 1024));
    const ctx = runtime.catalogAgent.contextFor(token);
    if (!ctx) throw new DomainError('unauthorized', m.srv_core_unauthorized());
    const answer = await runtime.catalogAgent.handle(ctx, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
  } catch (error) { sendError(res, error instanceof DomainError ? error : new DomainError('validation_error', m.srv_core_invalid_json())); }
}

/**
 * The browser tools of an agent run, as the image tools are served: its own token, and a call that
 * may wait up to 30 minutes for the person streams its answer with a heartbeat.
 */
async function serveBrowserMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: the auth scheme
  const ctx = token ? runtime.browser.contextFor(token) : null;
  if (!ctx) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  let message: unknown;
  try {
    message = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof DomainError) return sendError(res, error);
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); // i18n-ignore: JSON-RPC protocol text
  }
  const call = typeof message === 'object' && message !== null && (message as { method?: unknown }).method === 'tools/call' && (message as { id?: unknown }).id !== undefined;
  if (!call || !/\btext\/event-stream\b/i.test(req.headers.accept ?? '')) {
    const answer = await runtime.browser.handle(ctx, message);
    if (answer) sendJson(res, 200, answer);
    else res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  // A CLI that gives up on the call (it closed the request) ends what it waits for.
  const left = new AbortController();
  res.on('close', () => {
    clearInterval(keepAlive);
    if (!res.writableEnded) left.abort();
  });
  try {
    const answer = await runtime.browser.handle(ctx, message, left.signal);
    if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
  } finally {
    clearInterval(keepAlive);
  }
}

async function serveImagesMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: the auth scheme
  const ctx = token ? runtime.images.contextFor(token) : null;
  if (!ctx) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  // A client may offer to listen (GET) or to end its session (DELETE); this server does neither.
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  let message: unknown;
  try {
    message = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof DomainError) return sendError(res, error);
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); // i18n-ignore: JSON-RPC protocol text
  }
  const call = typeof message === 'object' && message !== null && (message as { method?: unknown }).method === 'tools/call' && (message as { id?: unknown }).id !== undefined;
  if (!call || !/\btext\/event-stream\b/i.test(req.headers.accept ?? '')) {
    const answer = await handleImagesMcp(runtime.images, ctx, message);
    if (answer) sendJson(res, 200, answer);
    else res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => clearInterval(keepAlive));
  try {
    const answer = await handleImagesMcp(runtime.images, ctx, message);
    if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
  } finally {
    clearInterval(keepAlive);
  }
}

async function serveDocumentsMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!token || !runtime.documents.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  let message: unknown;
  try { message = JSON.parse(await readBody(req, 8 * 1024 * 1024)); }
  catch (error) {
    if (error instanceof DomainError) return sendError(res, error);
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); // i18n-ignore: JSON-RPC protocol
  }
  const call = typeof message === 'object' && message !== null && (message as { method?: unknown }).method === 'tools/call' && (message as { id?: unknown }).id !== undefined;
  if (!call || !/\btext\/event-stream\b/i.test(req.headers.accept ?? '')) {
    const answer = await handleDocumentsMcp(runtime.documents, token, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => clearInterval(keepAlive));
  try {
    const answer = await handleDocumentsMcp(runtime.documents, token, message);
    if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
  } finally { clearInterval(keepAlive); }
}

async function serveMediaMcp(runtime: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''; // i18n-ignore: auth scheme
  if (!token || !runtime.mediaAccess.contextFor(token)) return sendError(res, new DomainError('unauthorized', m.srv_core_unauthorized()));
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  let message: unknown;
  try { message = JSON.parse(await readBody(req, 8 * 1024 * 1024)); }
  catch (error) {
    if (error instanceof DomainError) return sendError(res, error);
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); // i18n-ignore: JSON-RPC protocol
  }
  const call = typeof message === 'object' && message !== null && (message as { method?: unknown }).method === 'tools/call' && (message as { id?: unknown }).id !== undefined;
  if (!call || !/\btext\/event-stream\b/i.test(req.headers.accept ?? '')) {
    const answer = await handleMediaMcp(runtime.mediaAccess, token, message);
    if (answer) sendJson(res, 200, answer); else res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.flushHeaders();
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => clearInterval(keepAlive));
  try {
    const answer = await handleMediaMcp(runtime.mediaAccess, token, message);
    if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
  } finally { clearInterval(keepAlive); }
}

function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new DomainError('payload_too_large', m.srv_core_body_too_large()));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** A file upload's bytes, refused once it grows past the limit. */
function readBinary(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) return Promise.reject(new DomainError('payload_too_large', m.srv_core_file_too_large({ size: limit / 1024 / 1024 })));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new DomainError('payload_too_large', m.srv_core_file_too_large({ size: limit / 1024 / 1024 })));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DomainError('validation_error', m.srv_core_invalid_json());
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  sendRaw(res, status, JSON.stringify(value));
}

function sendRaw(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function sendError(res: ServerResponse, error: unknown): void {
  // macOS kept Orqestria out of a folder: the page offers System Settings (folderAccess.ts).
  error = folderAccessError(error) ?? error;
  if (error instanceof DomainError) {
    sendJson(res, error.status, { error: { code: error.code, message: error.message, details: error.details ?? null } });
    return;
  }
  console.error(error);
  sendJson(res, 500, { error: { code: 'internal_error', message: m.srv_core_internal_error() } });
}

/** A next check is a time ahead: one already past means no check is due by itself (a person's hold, an ended wait), so none is shown. */
function ahead(at: string | null): string | null {
  return at && Date.parse(at) > Date.now() ? at : null;
}
