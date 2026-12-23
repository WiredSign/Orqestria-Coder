import type { ScheduleDefinition, ScheduledTask, ScheduledTaskRun } from '../../../server/src/scheduledTaskTypes';
import type { WorkItemLinks } from '../../../server/src/workItemLinks';
import type { IntakePlan, IntakeLaunch } from '../../../server/src/projectIntakePlan';
/**
 * Typed client for the Orqestria runtime API (packages/server/README.md). The bearer token comes
 * from an authenticated page or one-use browser pairing. It remains in this origin's tab storage,
 * never cookies shared with other loopback ports, and is never put in a URL.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { ProjectStatus } from '../../app/projectStatus/types';
import type { AgentToolInventory, McpSetupRequest, PublishSetupRequest } from './agentHosting';
import type { InboxPage, NoticeRoute } from './notices';
import type { SetupProviderId, SetupProviderState, SetupWelcome, SetupState, EnvironmentStatus, EnvironmentJob, SetupInstallJob, SetupSignIn, SetupFolderInfo, SetupChosenFolder } from './setup';
import type {
  AnalysisRecord, ConnectionCheck, DeploymentApproval, DeploymentPlan, DeploymentRule, DeploymentRun, DnsAction, DomainBindingView, DraftView,
  Environment, InstallJob, LoginSession, PublishAnswer, PublishOverview, PublishRuleInput, QuestionId, RequestedPlanKind, RunLogPage, RunView,
  SshSetupAction, SshSetupView, FileSetupAction, FileSetupView, DoSetupAction, DoSetupView, StepDecision, ToolId, ToolStatus, WwwMode,
} from '../../app/publish/types';

/** A stored site sign-in as the runtime shows it: never the password or the authenticator key. */
export interface BrowserLogin { name: string; site: string | null; username: string | null; totp: boolean }
export interface BrowserLoginRequest {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  owner: { type: 'work_item'; workItemId: string } | { type: 'chat_reply'; conversationId: string; messageId: string };
  name: string;
  site: string;
  reason: string;
  saved: boolean;
  createdAt: string;
}
export interface BrowserActivity {
  id: string; kind: 'browser' | 'app';
  projectId: string;
  agentId: string;
  agentName: string;
  avatarUrl: string | null;
  title: string;
  owner: { type: 'work_item'; workItemId: string } | { type: 'chat_reply'; conversationId: string; messageId: string };
}

export interface ProjectMediaView {
  gemini: { configured: boolean; testedAt: string | null };
  flow: { enabled: boolean };
  flowMusic: { enabled: boolean };
}

export interface ServerAgentRef {
  id: string;
  name: string;
  avatarUrl: string | null;
  provider: string;
}

export interface ServerCard {
  links?: WorkItemLinks;
  id: string;
  title: string;
  type: 'epic' | 'task' | 'subtask' | 'bug' | 'spike';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  state: string;
  phase: string | null;
  /** The current phase's id (packages/server/src/workflow/templates.ts PhaseId), named in the UI's language; older runtimes leave it out. */
  phaseId?: string | null;
  parent: { id: string; title: string } | null;
  lead: ServerAgentRef | null;
  reviewers: ServerAgentRef[];
  commentCount: number;
  /** Input and output tokens all its runs took, as the CLIs reported them; null when none did. Older runtimes leave it out. */
  tokens?: number | null;
  subtasks: Array<{ id: string; title: string; state: string }>;
  workingAgent: ServerAgentRef | null;
  reviewVerdict: 'approved' | 'changes_requested' | null;
  dependsOn: string[];
  runState: string | null;
  blockedReason: string | null;
  /** blockedReason as a code with its fields, said in the UI's language; older runtimes and other reasons leave it out. */
  blockedDetail?: BlockDetail | null;
  unblockQuestion?: UnblockQuestion | null;
  pendingApprovalId: string | null;
  progress: { done: number; total: number } | null;
  staleDocuments?: number;
  source?: string;
  sentry?: { shortId: string | null; permalink: string | null; recurrences: number } | null;
  /** The built-in error ticket the card was made for. */
  errorTicket?: { number: number; count: number } | null;
  /** Came from an Agent Hub task. */
  fromChat?: boolean;
  stoppedTask?: { id: string; started: boolean } | null;
  /** Builds a part of the project's Roadmap. */
  roadmap?: boolean;
  /** Finished work waiting for a person before Done (Board settings Review column). */
  reviewPending?: boolean;
  /** Merged into the default branch (Board settings Deploy column). */
  integrated?: boolean;
  /** Its merged code is in the release live now (the Live column, with automatic go-live on). */
  live?: boolean;
}

export interface BoardSnapshot {
  projectId: string;
  lastEventId: number;
  cards: ServerCard[];
  agents: ServerAgentRef[];
  /** Automatic go-live is on: the board's last column is Live, not Deploy. */
  goLive?: boolean;
}

export interface ServerProject {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  status: string;
  /** hubWaitingCount: Agent Hub conversations waiting for the person; hubWorkingCount: the others an agent works in. */
  stats?: { runningCount: number; blockedCount: number; waitingApprovalCount: number; doneCount: number; total: number; hubWaitingCount?: number; hubWorkingCount?: number; progressPercent?: number | null };
}

export interface ProjectOverview {
  id: string;
  name: string;
  goal: string | null;
  updatedAt: string;
  totalCount: number;
  doneCount: number;
  blockedCount: number;
  progressPercent?: number | null;
  agents: ServerAgentRef[];
  /** The person paused the whole project: nothing in it starts or continues. */
  paused: boolean;
  /** Agents with an agent run in progress in this project right now. */
  runningAgentIds: string[];
}

export interface ServerEvent {
  id?: number;
  projectId: string | null;
  type: string;
  payload: Record<string, unknown>;
  actor?: string;
  createdAt: string;
}

export type BoardThresholdKey =
  | 'maxOpenSubtasksPerParent'
  | 'maxTotalSubtasksPerParent'
  | 'maxAgentExchangeRounds'
  | 'maxSubtaskDepth'
  | 'maxReviewRounds'
  | 'maxConversationContext'
  | 'maxCommentLength'
  | 'maxActiveRuns'
  | 'autoArchiveDoneDays'
  | 'maxTaskTokensMillions'
  | 'maxProjectDayTokensMillions';

export interface BoardSettings {
  values: Record<BoardThresholdKey, number>;
  /** In display order, with the default, the allowed range and ContentTrail's icon. */
  thresholds: Array<{ key: BoardThresholdKey; default: number; min: number; max: number; icon: string }>;
  /** Switches: agents pull from the Backlog after a finished task; optional Review and Deploy columns. */
  options: BoardOptions;
  /** The project's own test command (null: automatic), and what the main checkout's files give. */
  /** `database`: the database a person approved for the tests to reset; `detected` already counts on it. */
  tests: { command: string[] | null; off: boolean; detected: TestDetection; database: TestDatabase | null };
}

/** A database as a test configuration names it: its connection and its name or file. */
export interface TestDatabase { connection: string; database: string }

export type TestDetection =
  /** `database`: the suite runs on this database, which a person approved for it. */
  | { kind: 'command'; argv: string[]; database?: TestDatabase }
  /** `database`: the one database the suite names, which a person may approve. */
  | { kind: 'unsafe'; argv: string[]; reason: 'resets_database'; database?: TestDatabase }
  | { kind: 'none' };

export interface BoardOptions {
  autoPullBacklog: boolean;
  reviewColumn: boolean;
  deployColumn: boolean;
  desktopApps: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Commits per graph page, the server's default; its "load more" body has none. */
export const GIT_GRAPH_PAGE_SIZE = 300;
/** The most files one commit from the Git page takes: the server's bound on `paths` and `seen`. */
export const GIT_COMMIT_MAX_FILES = 500;

/** Fallback for hosts without the desktop recovery bridge. */
export const RUNTIME_UNREACHABLE: string = m.shell_runtime_unreachable();

export function readToken(doc: Document = document): string {
  const injected = doc.querySelector<HTMLMetaElement>('meta[name="orqestria-token"]')?.content.trim() ?? '';
  try {
    const storage = doc.defaultView?.sessionStorage;
    if (injected) storage?.setItem('orqestria.owner-token', injected);
    return injected || storage?.getItem('orqestria.owner-token') || '';
  } catch { return injected; }
}

export type CatalogKind = 'skill' | 'agent' | 'team' | 'workflow' | 'project';
export interface CatalogDirectoryPackage {portraits?: Array<{id: string; name: string; avatarUrl: string | null}>; id: string; slug: string; kind: CatalogKind; name: string; description: string; version: string; url: string; state: 'installed' | 'partial' | 'available' | 'unknown'}
export interface CatalogDirectoryListing {
  schemaVersion: 1; locale: 'en' | 'hu' | 'de'; source: 'online' | 'cached'; stale: boolean; checkedAt: string;
  packages: CatalogDirectoryPackage[]; pagination: {page: number; perPage: number; total: number; lastPage: number}; counts: Record<CatalogKind, number>;
}
export interface CatalogTeam { id: string; name: string; description: string; agentIds: string[] }
export interface CatalogPackage { id: string; version: string; kind: CatalogKind; root: string; name: string; description: string; readme: string; requirements: string[] }
export interface CatalogTemplate { id: string; package: CatalogPackage }
export interface CatalogReceipt { id: string; origin: string; version: string; kind: CatalogKind; root: string; mappedIds: Record<string, Record<string, string>>; installedAt: string }
export interface CatalogPreview { source?: 'catalog' | 'local'; existing?: {installed: number; total: number; attention?: number}; assets?: Array<{entityId: string; mediaType: string; base64: string}>; previewId: string; package: CatalogPackage; counts: Record<string, number>; files: Array<{entityId: string; path: string; bytes: number; executable: boolean}>; warnings: string[]; installed: boolean }
export interface RepositoryProjectPreview {
  previewId?: string;
  repository: { id: string; name: string; repoUrl: string; categoryId: string; kind: 'application' | 'starter' | 'generator' | 'reference' };
  agents: Array<{ id?: string; name: string; role: string; available: boolean; enabled: boolean | null }>;
}
export interface RepositoryFoundation {
  slug: string; name: string; kind: RepositoryProjectPreview['repository']['kind']; repoUrl: string;
  categoryIds: string[]; stack: string[]; licenseLabel: string; summary: string; why: string; url: string;
}
export interface RepositoryFoundationList {
  repositories: RepositoryFoundation[];
  categories: Array<{id: string; title: string; count: number}>;
  source: 'online' | 'cached' | 'bundled'; stale: boolean; checkedAt?: string;
  pagination: {page: number; perPage: number; total: number; lastPage: number};
}
export interface RepositoryFoundationRecommendation {
  repository: RepositoryFoundation | null; preview: RepositoryProjectPreview | null;
  reason: string; limitation: string | null;
  source: 'online' | 'cached' | 'bundled'; stale: boolean; checkedAt: string;
}
export interface RepositoryProjectInput {previewId?: string; name: string; parentPath: string; description?: string; projectLead?: ProjectLeadInput}

export class OrqestriaClient {
  scheduledTasks = (projectId: string) => this.request<ScheduledTask[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks`);
  createScheduledTask = (projectId: string, input: ScheduleDefinition, idempotencyKey: string) => this.request<ScheduledTask>('POST', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks`, { ...input, idempotencyKey }, { 'Idempotency-Key': idempotencyKey });
  updateScheduledTask = (projectId: string, id: string, input: Partial<ScheduleDefinition> & { expectedVersion: number }) => this.request<ScheduledTask>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks/${encodeURIComponent(id)}`, input);
  archiveScheduledTask = (projectId: string, id: string, expectedVersion: number) => this.request<ScheduledTask>('POST', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks/${encodeURIComponent(id)}/archive`, { expectedVersion });
  runScheduledTask = (projectId: string, id: string, idempotencyKey: string) => this.request<WorkItemDetail>('POST', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks/${encodeURIComponent(id)}/run-now`, { idempotencyKey }, { 'Idempotency-Key': idempotencyKey });
  scheduledTaskHistory = (projectId: string, id: string) => this.request<ScheduledTaskRun[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/scheduled-tasks/${encodeURIComponent(id)}/history?limit=100`);

  power = (): Promise<{ enabled: boolean }> => this.request('GET', '/api/power');
  setPower = (enabled: boolean): Promise<{ enabled: boolean }> => this.request('PUT', '/api/power', { enabled });

  catalogPackages = (input: {locale: 'en' | 'hu' | 'de'; kind?: CatalogKind; q?: string; page?: number; refresh?: boolean}, signal?: AbortSignal) => {
    const query = new URLSearchParams({locale: input.locale, perPage: '24'});
    if (input.kind) query.set('kind', input.kind);
    if (input.q) query.set('q', input.q);
    if (input.page) query.set('page', String(input.page));
    if (input.refresh) query.set('refresh', '1');
    return this.request<CatalogDirectoryListing>('GET', `/api/catalog/packages?${query}`, undefined, {}, signal);
  };
  catalogLibrary = () => this.request<{teams: CatalogTeam[]; installations: CatalogReceipt[]; templates: CatalogTemplate[]}>('GET', '/api/catalog/library');
  catalogTeam = (input: Omit<CatalogTeam, 'id'>) => this.request<CatalogTeam>('POST', '/api/catalog/teams', input);
  catalogAssignTeam = (id: string, projectId: string) => this.request('POST', `/api/catalog/teams/${encodeURIComponent(id)}/assign`, {projectId});
  catalogExport = (input: {kind: CatalogKind; id: string; package: Omit<CatalogPackage, 'kind' | 'root'>; agentIds?: string[]; workflowIds?: string[]}) => this.request<unknown>('POST', '/api/catalog/export', input);
  catalogPreview = (input: {bundle: unknown} | {slug: string; version: string} | {templateId: string}) => this.request<CatalogPreview>('POST', '/api/catalog/preview', input);
  catalogInstall = (input: {previewId: string; confirm: true; project?: {name: string; parentPath: string}; projectId?: string}) => this.request<CatalogReceipt>('POST', '/api/catalog/install', input);
  repositoryProjectPreview = (slug: string) => this.request<RepositoryProjectPreview>('GET', `/api/catalog/repositories/${encodeURIComponent(slug)}`);
  createRepositoryProject = (slug: string, input: RepositoryProjectInput, idempotencyKey: string) => this.request<{projectId: string}>('POST', `/api/catalog/repositories/${encodeURIComponent(slug)}/projects`, input, {'Idempotency-Key': idempotencyKey});
  repositoryFoundations = (input: {locale: 'en'|'hu'|'de'; category?: string; q?: string; page?: number; refresh?: boolean}, signal?: AbortSignal) => {
    const query = new URLSearchParams({locale: input.locale, perPage: '10'});
    if (input.category) query.set('category', input.category);
    if (input.q) query.set('q', input.q);
    if (input.page) query.set('page', String(input.page));
    if (input.refresh) query.set('refresh', '1');
    return this.request<RepositoryFoundationList>('GET', `/api/catalog/repository-foundations?${query}`, undefined, {}, signal);
  };
  recommendRepositoryFoundation = (input: {description: string; locale: 'en'|'hu'|'de'}, signal?: AbortSignal) => this.request<RepositoryFoundationRecommendation>('POST', '/api/catalog/repository-recommendation', input, {}, signal);


  readonly baseUrl: string;
  readonly token: string;
  /** Told when macOS kept Orqestria out of a folder (folder_access_denied), with the path when known; the call still fails as usual. */
  onFolderAccessDenied: ((path: string | null) => void) | null = null;
  /** A 401: the session this page signed in with is gone (the computer's own address, phoneSurface.ts). */
  onUnauthorized: (() => void) | null = null;
  onRuntimeRecovery: ((recovering: boolean) => void) | null = null;
  private readonly recoverRuntime: (() => Promise<boolean>) | undefined;
  private recovery: Promise<boolean> | null = null;

  constructor(options: { baseUrl?: string; token: string; recoverRuntime?: () => Promise<boolean> }) {
    this.baseUrl = options.baseUrl ?? '';
    this.token = options.token;
    this.recoverRuntime = options.recoverRuntime;
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    // The runtime answers (error messages first of all) in the language the page shows.
    return { Authorization: `Bearer ${this.token}`, 'X-Orqestria-Actor': 'user', 'Accept-Language': getLocale(), ...extra }; // i18n-ignore: an HTTP header
  }

  /** Every request that failed, for Report a Problem (packages/ui/app/problemReport.ts). */
  onFailure?: (error: ApiError, method: string, path: string) => void;
  /** Every answer of the engines' sign-in checks. */
  onProviderHealth?: (list: ProviderHealth[]) => void;
  /** Every conversation's replies as read, for a reply that failed (problemReport.ts). */
  onChatMessages?: (messages: ChatMessage[]) => void;

  async request<T>(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, signal?: AbortSignal, retryRead = method === 'GET'): Promise<T> {
    try {
      return await this.requestRecovering<T>(method, path, body, extraHeaders, signal, retryRead);
    } catch (error) {
      if (error instanceof ApiError) this.onFailure?.(error, method, path);
      throw error;
    }
  }

  /** Restore the connection once. Never replay a write whose outcome may already be committed. */
  private async requestRecovering<T>(method: string, path: string, body: unknown, extraHeaders: Record<string, string>, signal: AbortSignal | undefined, retryRead: boolean): Promise<T> {
    try {
      return await this.requestOnce<T>(method, path, body, extraHeaders, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ApiError) || error.code !== 'runtime_unreachable') throw error;
      const recovered = await this.restoreConnection();
      signal?.throwIfAborted();
      if (recovered && retryRead && method === 'GET') return this.requestOnce<T>(method, path, body, extraHeaders, signal);
      const outcomeUnknown = method !== 'GET' && method !== 'HEAD';
      const message = outcomeUnknown
        ? (recovered ? m.shell_runtime_write_unconfirmed_recovered() : m.shell_runtime_write_unconfirmed())
        : (recovered ? m.shell_runtime_recovered() : m.shell_runtime_unreachable());
      throw new ApiError(error.status, 'runtime_unreachable', message, { outcomeUnknown, recovered });
    }
  }

  private restoreConnection(): Promise<boolean> {
    if (!this.recoverRuntime) return Promise.resolve(false);
    if (this.recovery) return this.recovery;
    let timeout: ReturnType<typeof setTimeout>;
    this.recovery = Promise.race([
      Promise.resolve().then(() => this.recoverRuntime!()),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), 90_000); }),
    ]).catch(() => false).finally(() => {
      clearTimeout(timeout);
      this.recovery = null;
      this.onRuntimeRecovery?.(false);
    });
    this.onRuntimeRecovery?.(true);
    return this.recovery;
  }

  /** `extraHeaders` carries e.g. Publish's Idempotency-Key unchanged. */
  private async requestOnce<T>(method: string, path: string, body: unknown, extraHeaders: Record<string, string>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers({ ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders }),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      });
      text = await res.text();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new ApiError(0, 'runtime_unreachable', m.shell_runtime_unreachable(), null);
    }
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null; // a proxy or gateway page, not the runtime
    }
    if (!res.ok) {
      const error = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
      if (!error && [502, 503, 504].includes(res.status)) throw new ApiError(res.status, 'runtime_unreachable', m.shell_runtime_unreachable(), null);
      if (res.status === 401) this.onUnauthorized?.();
      if (error?.code === 'folder_access_denied') {
        const path = (error.details as { path?: unknown } | null | undefined)?.path;
        this.onFolderAccessDenied?.(typeof path === 'string' ? path : null);
      }
      throw new ApiError(res.status, error?.code ?? 'error', error?.message ?? res.statusText, error?.details);
    }
    return data as T;
  }

  projectOverview = () => this.request<ProjectOverview[]>('GET', '/api/project-overview');
  projects = () => this.request<ServerProject[]>('GET', '/api/projects');
  /** Pauses or resumes the whole project: its running work stops and nothing new starts until resumed. */
  setProjectPaused = (projectId: string, paused: boolean) =>
    this.request<ServerProject>('POST', `/api/projects/${encodeURIComponent(projectId)}/${paused ? 'pause' : 'resume'}`, {});
  /** Opens the project folder in Finder (macOS) or File Explorer (Windows). */
  openProjectFolder = (projectId: string) =>
    this.request<Record<string, never>>('POST', `/api/projects/${encodeURIComponent(projectId)}/open-folder`, {});
  registerProject = (repoPath: string, name?: string) => this.request<ServerProject>('POST', '/api/projects', { repoPath, ...(name ? { name } : {}) });
  /** The app shows this project now, so the website's catalog card can name it. */
  projectOpened = (projectId: string) => this.request<{ ok: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/opened`, {});
  board = (projectId: string) => this.request<BoardSnapshot>('GET', `/api/projects/${encodeURIComponent(projectId)}/board`);
  workItemLinks = (projectId: string) => this.request<Record<string, WorkItemLinks>>('GET', `/api/projects/${encodeURIComponent(projectId)}/work-item-links`);
  agents = () => this.request<ServerAgentRef[]>('GET', '/api/agents');
  seedAgents = () => this.request<ServerAgentRef[]>('POST', '/api/agents/seed', {});
  createWorkItem = (projectId: string, input: {
    type: string; title: string; acceptance?: string[]; description?: string; parentId?: string; priority?: string;
    approvalPhases?: string[]; preferredLeadAgentId?: string; template?: string;
  }) =>
    this.request<{ id: string }>('POST', `/api/projects/${encodeURIComponent(projectId)}/work-items`, input);
  workItem = (workItemId: string) => this.request<WorkItemDetail>('GET', `/api/work-items/${encodeURIComponent(workItemId)}`);
  updateWorkItem = (workItemId: string, patch: WorkItemPatch) => this.request<WorkItemDetail>('PATCH', `/api/work-items/${encodeURIComponent(workItemId)}`, patch);
  transition = (workItemId: string, to: string) => this.request('POST', `/api/work-items/${encodeURIComponent(workItemId)}/transition`, { to });
  /** The person's own check of one acceptance criterion, with the reason; returns the work item with its evidence. */
  addEvidence = (workItemId: string, criterion: number, reason: string) =>
    this.request('POST', `/api/work-items/${encodeURIComponent(workItemId)}/evidence`, { criterion, reason }) as Promise<WorkItemDetail>;
  /** With `queue`, at the project's "tasks at once" limit the work item waits in Ready instead. */
  start = (workItemId: string, options: { queue?: boolean } = {}) =>
    this.request<{ queued?: boolean }>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/start`, options.queue ? { queue: true } : {});
  pause = (workItemId: string) => this.request('POST', `/api/work-items/${encodeURIComponent(workItemId)}/pause`, {});
  resume = (workItemId: string, note?: string) => this.request('POST', `/api/work-items/${encodeURIComponent(workItemId)}/resume`, note ? { note } : {});
  cancel = (workItemId: string, reason?: string) => this.request('POST', `/api/work-items/${encodeURIComponent(workItemId)}/cancel`, reason ? { reason } : {});
  /** Archive (with its subtasks), restore from the archive, delete for good (ContentTrail's drop zones). */
  archiveWorkItem = (workItemId: string) => this.request<{ archived: string[] }>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/archive`, {});
  /** Archives every done work item ("archive all" on the Done column); `kept` stayed on the board. */
  archiveDone = (projectId: string) => this.request<{ archived: string[]; kept: string[] }>('POST', `/api/projects/${encodeURIComponent(projectId)}/archive-done`, {});
  restoreWorkItem = (workItemId: string) => this.request<{ restored: string[] }>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/restore`, {});
  deleteWorkItem = (workItemId: string) => this.request<{ deleted: string[] }>('DELETE', `/api/work-items/${encodeURIComponent(workItemId)}`);
  archive = (projectId: string) => this.request<ArchivedWorkItem[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/archive`);
  /** The project's Board settings guardrails (ContentTrail's "Board settings" modal). */
  boardSettings = (projectId: string) => this.request<BoardSettings>('GET', `/api/projects/${encodeURIComponent(projectId)}/board-settings`);
  saveBoardSettings = (projectId: string, values: Partial<Record<BoardThresholdKey, number>> & Partial<BoardOptions> & { testCommand?: string | false | null }) =>
    this.request<BoardSettings>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/board-settings`, values);
  run = (workItemId: string) => this.request<RunDetail | null>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/run`);
  browserStatus = () => this.request<{ chrome: boolean; profileDir: string }>('GET', '/api/browser/status');
  browserSessions = (signal?: AbortSignal) => this.request<BrowserActivity[]>('GET', '/api/browser/sessions', undefined, {}, signal);
  browserSessionPreview = (id: string, signal?: AbortSignal) => this.request<{ image: string; loading?: boolean; starting?: boolean }>('GET', `/api/browser/sessions/${encodeURIComponent(id)}/preview`, undefined, {}, signal);
  showBrowserSession = (id: string) => this.request('POST', `/api/browser/sessions/${encodeURIComponent(id)}/show`, {});
  openBrowser = () => this.request('POST', '/api/browser/open', {});
  browserPasswords = () => this.request<{ names: string[]; logins?: BrowserLogin[] }>('GET', '/api/browser/passwords');
  /** `value` is the password; a field left out stays as stored, `null` takes the user name or the key away. */
  setBrowserPassword = (name: string, login: { value?: string; site?: string; username?: string | null; totp?: string | null }) => this.request('PUT', `/api/browser/passwords/${encodeURIComponent(name)}`, login);
  removeBrowserPassword = (name: string) => this.request('DELETE', `/api/browser/passwords/${encodeURIComponent(name)}`);
  /** Media connection views never include credentials. */
  mediaConnectionRequests = (projectId: string, conversationId: string) => this.request<{ requests: Array<{ id: string; provider: 'gemini' | 'flow' | 'flow-music'; owner: { type: 'conversation' | 'work_item'; id: string }; createdAt: string }> }>('GET', `/api/projects/${encodeURIComponent(projectId)}/media/requests?ownerType=conversation&ownerId=${encodeURIComponent(conversationId)}`);
  projectMedia = (projectId: string) => this.request<ProjectMediaView>('GET', `/api/projects/${encodeURIComponent(projectId)}/media`);
  saveGeminiMedia = (projectId: string, apiKey: string) => this.request<ProjectMediaView>('PUT', `/api/projects/${encodeURIComponent(projectId)}/media/gemini`, { apiKey });
  testGeminiMedia = (projectId: string) => this.request<ProjectMediaView>('POST', `/api/projects/${encodeURIComponent(projectId)}/media/gemini/test`, {});
  removeGeminiMedia = (projectId: string) => this.request<ProjectMediaView>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/media/gemini`);
  setMediaEnabled = (projectId: string, provider: 'flow' | 'flow-music', enabled: boolean) => this.request<ProjectMediaView>('PUT', `/api/projects/${encodeURIComponent(projectId)}/media/${provider}`, { enabled });

  /** The project's keys (names only; a value goes in once and never comes back). */
  projectKeys = (projectId: string) => this.request<{ names: string[] }>('GET', `/api/projects/${encodeURIComponent(projectId)}/keys`);
  setProjectKey = (projectId: string, name: string, value: string) => this.request('PUT', `/api/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(name)}`, { value });
  removeProjectKey = (projectId: string, name: string) => this.request('DELETE', `/api/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(name)}`);
  /** The person approves the database the project's tests name; a run that waited for it goes on. */
  approveTestDatabase = (projectId: string, database: TestDatabase) => this.request<BoardSettings>('PUT', `/api/projects/${encodeURIComponent(projectId)}/test-database`, database);
  withdrawTestDatabase = (projectId: string) => this.request<BoardSettings>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/test-database`);
  browserWaits = (projectId: string) => this.request<BrowserWait[]>('GET', `/api/browser/waits?projectId=${encodeURIComponent(projectId)}`);
  browserLoginRequests = (projectId: string, conversationId?: string) =>
    this.request<{ requests: BrowserLoginRequest[] }>('GET', `/api/browser/login-requests?${new URLSearchParams({ projectId, ...(conversationId ? { conversationId } : {}) })}`);
  answerBrowserWait = (waitId: string, answer: 'approved' | 'declined' | 'done') => this.request('POST', `/api/browser/waits/${encodeURIComponent(waitId)}/answer`, { answer });
  showBrowserWait = (waitId: string) => this.request('POST', `/api/browser/waits/${encodeURIComponent(waitId)}/show`, {});
  decide = (approvalId: string, decision: 'approve' | 'request_changes', comment?: string) =>
    this.request('POST', `/api/approvals/${encodeURIComponent(approvalId)}/decision`, { decision, ...(comment ? { comment } : {}) });
  dashboard = () => this.request<DashboardData>('GET', '/api/dashboard');
  dashboardCode = () => this.request<CodeStats[]>('GET', '/api/dashboard/code');
  team = () => this.request<ServerAgent[]>('GET', '/api/agents');
  createAgent = (input: AgentInput) => this.request<ServerAgent>('POST', '/api/agents', input);
  deleteAgent = (id: string) => this.request<{ removed: boolean }>('DELETE', `/api/agents/${encodeURIComponent(id)}`);
  updateAgent = (id: string, input: Partial<AgentInput>) => this.request<ServerAgent>('PATCH', `/api/agents/${encodeURIComponent(id)}`, input);
  /** The identity text that opens every prompt of an agent with these fields; nothing is saved. */
  identityPreview = (input: Pick<AgentInput, 'name' | 'role' | 'persona'>) => this.request<{ text: string }>('POST', '/api/agents/identity-preview', input);
  conversation = (workItemId: string) => this.request<TimelineEntry[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/conversation`);
  postComment = (workItemId: string, kind: 'comment' | 'change_request' | 'stop', body: string) =>
    this.request<{ effect: string }>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/comments`, { kind, body });
  worktree = (workItemId: string) => this.request<WorktreeStatus | null>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/worktree`);
  commits = (worktreeId: string) => this.request<CommitInfo[]>('GET', `/api/worktrees/${encodeURIComponent(worktreeId)}/commits`);
  commitDiff = (worktreeId: string, sha: string) => this.request<{ sha: string; patch: string; truncated: boolean }>('GET', `/api/worktrees/${encodeURIComponent(worktreeId)}/commits/${encodeURIComponent(sha)}`);
  branchDiff = (worktreeId: string) => this.request<{ stat: string; patch: string; truncated: boolean }>('GET', `/api/worktrees/${encodeURIComponent(worktreeId)}/diff`);
  /** `publish`: the person's go-ahead to publish what the merge carries (the board's Live column). */
  integrate = (workItemId: string, options: { publish?: boolean } = {}) =>
    this.request<IntegrationResult>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/integrate`, options.publish ? { publish: true } : {});
  integrations = (workItemId: string) => this.request<IntegrationResult[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/integrations`);
  resolveMerge = (workItemId: string, integrationId: string) =>
    this.request<{ id: string }>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/resolve-merge`, { integrationId });

  // Folder browser for project registration (directory names only)
  folders = (path?: string, showHidden = false) =>
    this.request<FolderListing>('GET', `/api/fs/folders?${new URLSearchParams({ ...(path ? { path } : {}), ...(showHidden ? { hidden: '1' } : {}) }).toString()}`);

  // System
  system = () => this.request<SystemInfo>('GET', '/api/system');
  /** Newer Orqestria versions on orqestria.com, as the runtime last saw them. */
  updates = () => this.request<UpdateState>('GET', '/api/updates');
  /** The agent CLIs' versions and what their automatic update last did (packages/server/src/cliUpdate/service.ts). */
  cliUpdates = () => this.request<CliUpdatesState>('GET', '/api/cli-updates');
  /** Looks on orqestria.com now and answers once it has. */
  checkUpdates = () => this.request<UpdateState>('POST', '/api/updates/check');
  /** Whether this Orqestria may start agents: its licence key (packages/server/src/licence/service.ts). */
  licence = () => this.request<LicenceState>('GET', '/api/licence');
  /** A code (with the terms accepted) through the account server, or a long key from before codes. */
  activateLicence = (input: { code: string; accepted: { terms: string; privacy: string } } | { key: string }) => this.request<LicenceState>('POST', '/api/licence', input);
  moveLicence = (input: { code: string; fromDeviceId: string; accepted: { terms: string; privacy: string } }) => this.request<LicenceState>('POST', '/api/licence/move', input);
  licenceOffer = () => this.request<LicenceOffer | null>('GET', '/api/licence/offer');
  systemLoad = () => this.request<SystemLoad>('GET', '/api/system/load');
  backupNow = () => this.request<{ file: string }>('POST', '/api/system/backup', {});
  checkIntegrity = () => this.request<{ checkedAt: string; result: string }>('POST', '/api/system/integrity', {});
  settings = () => this.request<RuntimeSettings>('GET', '/api/settings');
  updateSettings = (patch: Partial<RuntimeSettings>) => this.request<RuntimeSettings>('PATCH', '/api/settings', patch);
  /** macOS notices: a test notification, macOS's permission request, and System Settings › Notifications. */
  testNotices = () => this.request<{ route: NoticeRoute }>('POST', '/api/notices/test', {});
  allowNotices = () => this.request<{ route: Exclude<NoticeRoute, 'off'> }>('POST', '/api/notices/allow', {});
  openNoticeSettings = () => this.request<Record<string, never>>('POST', '/api/notices/open-settings', {});
  /** The notification center (the bell): every project's notices, newest first, a page at a time, with the unread count. */
  notices = (input: { before?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (input.limit) query.set('limit', String(input.limit));
    if (input.before) query.set('before', String(input.before));
    return this.request<InboxPage>('GET', `/api/notices${query.size ? `?${query}` : ''}`);
  };
  readNotice = (id: number) => this.request<{ read: boolean; unread: number }>('POST', `/api/notices/${id}/read`, {});
  /** Marks every notice read up to `through`, the newest the person saw. */
  readAllNotices = (through?: number) => this.request<{ marked: number; unread: number }>('POST', '/api/notices/read-all', through === undefined ? {} : { through });
  /** System Settings › Privacy & Security › Files and Folders, for a folder macOS kept from Orqestria. */
  openPrivacySettings = () => this.request<Record<string, never>>('POST', '/api/system/privacy-settings', {});
  /** The models a CLI offers, read from the installed CLI; the runtime caches it for a while. */
  providerModels = (provider: AgentInput['provider']) => this.request<ProviderModels>('GET', `/api/providers/${encodeURIComponent(provider)}/models`);
  /** Whether each CLI is installed and signed in, from the runtime's last probes. */
  providerHealth = () => this.request<ProviderHealth[]>('GET', '/api/providers/health').then((list) => {
    this.onProviderHealth?.(list);
    return list;
  });
  /** Probes a CLI's usage limits right now and returns its stored windows. */
  pauseProvider = (provider: string, paused: boolean) => this.request<{ paused: boolean }>('POST', `/api/providers/${encodeURIComponent(provider)}/pause`, { paused });
  refreshProviderQuota = (provider: string) => this.request<{ quota: DashboardData['quota'] }>('POST', `/api/providers/${encodeURIComponent(provider)}/quota/refresh`, {});

  // Workflows and the model levels their steps use
  /** The workflows a work item can run; `archived` adds the archived ones, which old work items and runs still name. */
  workflows = (options: { archived?: boolean } = {}) => this.request<ServerWorkflow[]>('GET', `/api/workflows${options.archived ? '?archived=1' : ''}`);
  /** One workflow with what is wrong with it (`problems`) and what deserves a look (`warnings`). */
  workflow = (key: string) => this.request<ServerWorkflow & WorkflowCheck>('GET', `/api/workflows/${encodeURIComponent(key)}`);
  /** A copy of the workflow `fromKey` under a new key; the name defaults to "<name> copy". */
  createWorkflow = (fromKey: string, name?: string) => this.request<ServerWorkflow>('POST', '/api/workflows', { fromKey, ...(name ? { name } : {}) });
  /** Checks a draft of a workflow without saving it. */
  checkWorkflow = (key: string, input: WorkflowInput) => this.request<WorkflowCheck>('POST', `/api/workflows/${encodeURIComponent(key)}/check`, input);
  /** `version` is the one the draft was loaded at: a workflow saved meanwhile answers 409 `version_conflict`, one with problems 400 `validation_error`. */
  saveWorkflow = (key: string, input: WorkflowInput, version: number) => this.request<ServerWorkflow>('PUT', `/api/workflows/${encodeURIComponent(key)}`, { ...input, version });
  /** Puts a built-in workflow back to the shipped one. */
  resetWorkflow = (key: string) => this.request<ServerWorkflow>('POST', `/api/workflows/${encodeURIComponent(key)}/reset`, {});
  archiveWorkflow = (key: string) => this.request<ServerWorkflow>('DELETE', `/api/workflows/${encodeURIComponent(key)}`);
  modelLevels = () => this.request<ModelLevels>('GET', '/api/model-levels');
  /** Changes only the levels it is given and answers the whole table. */
  saveModelLevels = (levels: ModelLevelsPatch) => this.request<ModelLevels>('PUT', '/api/model-levels', levels);

  // Topbar search: the project's work items, conversations and documents, the skills and the team
  search = (q: string, projectId?: string | null) =>
    this.request<SearchResults>('GET', `/api/search?${new URLSearchParams({ q, ...(projectId ? { projectId } : {}) }).toString()}`);

  // Knowledge Base
  registerKnowledgeSource = (projectId: string, input: {path:string; title:string}) => this.request<{document:KnowledgeDocument}>('POST', `/api/projects/${encodeURIComponent(projectId)}/knowledge/sources`, input);
  knowledge = (projectId: string, docType?: string) =>
    this.request<KnowledgeDocument[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/knowledge${docType ? `?docType=${encodeURIComponent(docType)}` : ''}`);
  searchKnowledge = (projectId: string, q: string, docType?: string) =>
    this.request<KnowledgeHit[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/knowledge/search?q=${encodeURIComponent(q)}${docType ? `&docType=${encodeURIComponent(docType)}` : ''}`);
  document = (documentId: string, version?: number) => this.request<KnowledgeDocumentDetail>('GET', `/api/knowledge/${encodeURIComponent(documentId)}${version ? `?version=${version}` : ''}`);
  createDocument = (projectId: string, input: { docType: string; title: string; content: string }) =>
    this.request<{ document: KnowledgeDocument }>('POST', `/api/projects/${encodeURIComponent(projectId)}/knowledge`, input);
  editDocument = (documentId: string, input: { content: string; title?: string; expectedVersion: number }) =>
    this.request<{ document: KnowledgeDocument }>('PATCH', `/api/knowledge/${encodeURIComponent(documentId)}`, input);
  setProtection = (documentId: string, humanProtected: boolean) => this.request<KnowledgeDocument>('POST', `/api/knowledge/${encodeURIComponent(documentId)}/protection`, { humanProtected });
  documentDiff = (documentId: string, from: number, to: number | { proposalId: string }) =>
    this.request<KnowledgeDiff>('GET', `/api/knowledge/${encodeURIComponent(documentId)}/diff?from=${from}&${typeof to === 'number' ? `to=${to}` : `proposal=${encodeURIComponent(to.proposalId)}`}`);
  decideProposal = (proposalId: string, decision: 'accept' | 'reject') => this.request('POST', `/api/knowledge/proposals/${encodeURIComponent(proposalId)}/decision`, { decision });
  consistency = (projectId: string) => this.request<ConsistencyReport>('GET', `/api/projects/${encodeURIComponent(projectId)}/knowledge/consistency`);
  knowledgeGraph = (projectId: string) => this.request<KnowledgeGraph>('GET', `/api/projects/${encodeURIComponent(projectId)}/knowledge/graph`);

  // Roadmap (packages/server/src/roadmap/http.ts): every path under the project; creates carry an Idempotency-Key.
  private roadmapPath = (projectId: string, rest = '') => `/api/projects/${encodeURIComponent(projectId)}/roadmap${rest}`;
  /** A create's Idempotency-Key: the caller makes one per thing it creates and sends the same one on a retry. */
  roadmapKey = () => `roadmap:${crypto.randomUUID()}`; // i18n-ignore: an idempotency key
  roadmap = (projectId: string) => this.request<RoadmapSnapshot>('GET', this.roadmapPath(projectId));
  roadmapLeftovers = (projectId: string) => this.request<RoadmapLeftovers>('GET', this.roadmapPath(projectId, '/leftovers'));
  updateRoadmapPlan = (projectId: string, patch: { goal?: string; audience?: string; releaseGoal?: string; expectedVersion: number }) =>
    this.request<RoadmapPlan>('PATCH', this.roadmapPath(projectId, '/plan'), patch);
  createRoadmapItem = (projectId: string, input: { parentId: string | null; title: string; committed?: boolean; kind?: RoadmapKind; description?: string; position?: number }, key: string) =>
    this.request<RoadmapItem & { eventId: number }>('POST', this.roadmapPath(projectId, '/items'), input, { 'Idempotency-Key': key }); // i18n-ignore: an HTTP header
  updateRoadmapItem = (projectId: string, itemId: string, patch: { title?: string; description?: string; kind?: RoadmapKind; route?: string | null; committed?: boolean; expectedVersion: number }) =>
    this.request<RoadmapItem>('PATCH', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}`), patch);
  moveRoadmapItem = (projectId: string, itemId: string, input: { parentId: string | null; position: number; expectedVersion: number }) =>
    this.request<RoadmapItem & { eventId: number }>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/move`), input);
  archiveRoadmapItem = (projectId: string, itemId: string, expectedVersion: number) =>
    this.request<{ archived: string[]; eventId: number }>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/archive`), { expectedVersion });
  /** "Visszavonás": the inverse of one add, move or archive, refused when anything it touches changed since. */
  undoRoadmap = (projectId: string, eventId: number) =>
    this.request<{ undone: string; itemIds: string[] }>('POST', this.roadmapPath(projectId, '/undo'), { eventId });
  restoreRoadmapItem = (projectId: string, itemId: string) =>
    this.request<{ restored: string[] }>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/restore`), {});
  keepRoadmapItemAsNote = (projectId: string, itemId: string, expectedVersion: number) =>
    this.request<RoadmapNote>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/keep-as-note`), { expectedVersion });
  addRoadmapNote = (projectId: string, itemId: string, text: string, key: string) =>
    this.request<RoadmapNote>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/notes`), { text }, { 'Idempotency-Key': key }); // i18n-ignore: an HTTP header
  updateRoadmapNote = (projectId: string, noteId: string, input: { text: string; expectedVersion: number }) =>
    this.request<RoadmapNote>('PATCH', this.roadmapPath(projectId, `/notes/${encodeURIComponent(noteId)}`), input);
  archiveRoadmapNote = (projectId: string, noteId: string) =>
    this.request<{ archived: true }>('POST', this.roadmapPath(projectId, `/notes/${encodeURIComponent(noteId)}/archive`), {});
  addRoadmapCriterion = (projectId: string, itemId: string, text: string, key: string) =>
    this.request<RoadmapCriterion>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/criteria`), { text }, { 'Idempotency-Key': key }); // i18n-ignore: an HTTP header
  updateRoadmapCriterion = (projectId: string, criterionId: string, patch: { text?: string; weight?: number; weightReason?: string; expectedVersion: number }) =>
    this.request<RoadmapCriterion>('PATCH', this.roadmapPath(projectId, `/criteria/${encodeURIComponent(criterionId)}`), patch);
  archiveRoadmapCriterion = (projectId: string, criterionId: string) =>
    this.request<{ archived: true }>('POST', this.roadmapPath(projectId, `/criteria/${encodeURIComponent(criterionId)}/archive`), {});
  linkRoadmapWorkItem = (projectId: string, itemId: string, workItemId: string) =>
    this.request<{ linked: true }>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/links`), { workItemId });
  unlinkRoadmapWorkItem = (projectId: string, itemId: string, workItemId: string) =>
    this.request<{ unlinked: true }>('DELETE', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/links/${encodeURIComponent(workItemId)}`));
  workItemRoadmap = (workItemId: string) =>
    this.request<{ parts: Array<{ itemId: string; path: string[] }> }>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/roadmap`);
  makeRoadmapItem = (projectId: string, itemId: string, force: boolean) =>
    this.request<RoadmapTaskStart>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/make`), force ? { force } : {});
  confirmRoadmapItem = (projectId: string, itemId: string, expectedVersion: number) =>
    this.request<{ confirmed: number }>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/confirm`), { expectedVersion });
  checkRoadmap = (projectId: string, itemIds: string[]) =>
    this.request<{ started: boolean; itemIds: string[] }>('POST', this.roadmapPath(projectId, '/check'), { itemIds });
  composeRoadmap = (projectId: string, answers?: string[]) =>
    this.request<RoadmapAiProposal>('POST', this.roadmapPath(projectId, '/compose'), answers?.length ? { answers } : {});
  elaborateRoadmapItem = (projectId: string, itemId: string) =>
    this.request<RoadmapAiProposal>('POST', this.roadmapPath(projectId, `/items/${encodeURIComponent(itemId)}/elaborate`), {});
  roadmapAiProposal = (projectId: string, proposalId: string) =>
    this.request<RoadmapAiProposal>('GET', this.roadmapPath(projectId, `/ai/${encodeURIComponent(proposalId)}`));
  applyRoadmapAi = (projectId: string, proposalId: string, input: RoadmapAiApply) =>
    this.request<{ created: string[] }>('POST', this.roadmapPath(projectId, `/ai/${encodeURIComponent(proposalId)}/apply`), input);
  dismissRoadmapAi = (projectId: string, proposalId: string) =>
    this.request<{ dismissed: true }>('POST', this.roadmapPath(projectId, `/ai/${encodeURIComponent(proposalId)}/dismiss`), {});
  acceptRoadmapIdea = (projectId: string, proposalId: string) =>
    this.request<RoadmapItem>('POST', this.roadmapPath(projectId, `/proposals/${encodeURIComponent(proposalId)}/accept`), {});
  dismissRoadmapIdea = (projectId: string, proposalId: string) =>
    this.request<{ dismissed: true }>('POST', this.roadmapPath(projectId, `/proposals/${encodeURIComponent(proposalId)}/dismiss`), {});
  stale = (workItemId: string) => this.request<StaleFlag[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/stale`);
  revalidate = (workItemId: string) => this.request<StaleFlag[]>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/revalidate`, {});
  dismissOutdated = (flagId: string) => this.request<OutdatedFlag>('POST', `/api/knowledge/outdated/${encodeURIComponent(flagId)}/dismiss`, {});
  workItemProposals = (workItemId: string) => this.request<DocumentChangeProposal[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/proposals`);

  // Skills
  skills = (projectId?: string) => this.request<SkillInfo[]>('GET', `/api/skills${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`);
  skill = (skillId: string) => this.request<SkillInfo & { body: string }>('GET', `/api/skills/${encodeURIComponent(skillId)}`);
  skillSources = () => this.request<SkillSources>('GET', '/api/skills/sources');
  setSkillPaths = (paths: string[]) => this.request<{ configuredPaths: string[] }>('POST', '/api/skills/paths', { paths });
  discoverSkills = () => this.request<DiscoveryReport>('POST', '/api/skills/discover', {});
  /** projectId: also turned on in that project. */
  createSkill = (input: { name: string; description: string; body: string; agentIds?: string[]; active?: boolean; projectId?: string }) => this.request<SkillInfo>('POST', '/api/skills', input);
  updateSkill = (skillId: string, patch: { name?: string; description?: string; body?: string; agentIds?: string[]; active?: boolean }) =>
    this.request<SkillInfo>('PATCH', `/api/skills/${encodeURIComponent(skillId)}`, patch);
  importSkill = (content: string, name?: string, projectId?: string) =>
    this.request<SkillInfo>('POST', '/api/skills/import', { content, ...(name ? { name } : {}), ...(projectId ? { projectId } : {}) });
  importSkillFromUrl = (url: string, projectId?: string) => this.request<SkillInfo>('POST', '/api/skills/import-url', { url, ...(projectId ? { projectId } : {}) });
  /** The skills on (and turned off) in a project, and the templates with what its repository looks like. */
  projectSkills = (projectId: string) => this.request<ProjectSkills>('GET', `/api/projects/${encodeURIComponent(projectId)}/skills`);
  activateProjectSkills = (projectId: string, skillIds: string[]) =>
    this.request<ProjectSkill[]>('POST', `/api/projects/${encodeURIComponent(projectId)}/skills`, { skillIds });
  /** skills: the template's skills to install, by name (all when left out); linked ones are fetched now. */
  installSkillTemplate = (projectId: string, templateId: string, skills?: string[]) =>
    this.request<{ skills: ProjectSkill[]; problems: string[] }>('POST', `/api/projects/${encodeURIComponent(projectId)}/skills/install`, { templateId, ...(skills ? { skills } : {}) });
  deactivateProjectSkill = (projectId: string, skillId: string) =>
    this.request<{ off: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/off`, {});
  /** Takes an installed or added skill off the project's list (defaults and repository skills are only turned off). */
  removeProjectSkill = (projectId: string, skillId: string) =>
    this.request<{ removed: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/remove`, {});
  promoteProjectSkill = (projectId: string, skillId: string) =>
    this.request<SkillInfo>('POST', `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/promote`, {});
  /** The AI team members with whether each is active in this project. */
  projectAgents = (projectId: string) => this.request<ProjectAgent[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/agents`);
  activateProjectAgents = (projectId: string, agentIds: string[]) =>
    this.request<ProjectAgent[]>('POST', `/api/projects/${encodeURIComponent(projectId)}/agents`, { agentIds });
  deactivateProjectAgent = (projectId: string, agentId: string) =>
    this.request<{ off: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/off`, {});
  securityAgents = (projectId: string) =>
    this.request<{ agentIds: string[] }>('GET', `/api/projects/${encodeURIComponent(projectId)}/security-agents`);
  setSecurityAgents = (projectId: string, agentIds: string[]) =>
    this.request<{ agentIds: string[] }>('PUT', `/api/projects/${encodeURIComponent(projectId)}/security-agents`, { agentIds });
  setSkillTrust = (skillId: string, trust: SkillInfo['trust'], acknowledgeExecutable = false) =>
    this.request<SkillInfo>('POST', `/api/skills/${encodeURIComponent(skillId)}/trust`, { trust, ...(acknowledgeExecutable ? { acknowledgeExecutable } : {}) });
  assignSkill = (skillId: string, input: { agentId?: string | null; phase?: string | null; projectId?: string | null; mode: SkillAssignment['mode'] }) =>
    this.request<SkillAssignment>('POST', `/api/skills/${encodeURIComponent(skillId)}/assignments`, input);
  unassignSkill = (assignmentId: string) => this.request('POST', `/api/skill-assignments/${encodeURIComponent(assignmentId)}/remove`, {});

  // Sentry
  sentry = (projectId: string) => this.request<{ integration: SentryIntegration | null; issues: SentryIssue[] }>('GET', `/api/projects/${encodeURIComponent(projectId)}/sentry`);
  configureSentry = (projectId: string, input: Record<string, unknown>) => this.request<SentryIntegration>('POST', `/api/projects/${encodeURIComponent(projectId)}/sentry`, input);
  /** Token in the body, not the URL; without one the server uses the stored token. */
  sentryOptions = (projectId: string, input: { baseUrl?: string; apiToken?: string; organization?: string; project?: string }) =>
    this.request<SentryOptions>('POST', `/api/projects/${encodeURIComponent(projectId)}/sentry/options`, input);
  reconcileSentry = (projectId: string) => this.request<{ checked: number; outcomes: Record<string, number> }>('POST', `/api/projects/${encodeURIComponent(projectId)}/sentry/reconcile`, {});
  sentryIssueFor = (workItemId: string) => this.request<SentryIssue | null>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/sentry`);

  // Built-in error tracking
  errors = (projectId: string) => this.request<ErrorsView>('GET', `/api/projects/${encodeURIComponent(projectId)}/errors`);
  configureErrors = (projectId: string, input: Partial<Pick<ErrorTrackingSettings, 'enabled' | 'mode' | 'minLevel' | 'environments' | 'browser'>>) =>
    this.request<ErrorTrackingSettings>('POST', `/api/projects/${encodeURIComponent(projectId)}/errors`, input);
  setErrorStatus = (projectId: string, ticketId: string, status: ErrorTicket['status']) =>
    this.request<ErrorTicket>('POST', `/api/projects/${encodeURIComponent(projectId)}/errors/${encodeURIComponent(ticketId)}`, { status });
  addReporterTask = (projectId: string) => this.request<{ id: string }>('POST', `/api/projects/${encodeURIComponent(projectId)}/errors/reporter-task`, {});

  // Git page (server gitView.ts): all reads except gitCommitFiles, a person's commit.
  /**
   * One page of the commit graph. The first page is a GET and the server picks the tips; "load
   * more" passes that page's `tips` and goes over POST, since a list of commit ids can outgrow a
   * URL. The POST carries no Idempotency-Key, which would make the server store every page.
   */
  gitGraph(projectId: string, options: { limit?: number; skip?: number; tips?: string[]; branch?: string } = {}): Promise<GitGraphPage> {
    const path = `/api/projects/${encodeURIComponent(projectId)}/git/graph`;
    // The POST body has no defaults on the server; its tips already say where the branch filter started.
    if (options.tips) return this.request('POST', path, { skip: options.skip ?? 0, limit: options.limit ?? GIT_GRAPH_PAGE_SIZE, tips: options.tips });
    const query = new URLSearchParams({
      ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      ...(options.skip !== undefined ? { skip: String(options.skip) } : {}),
      ...(options.branch !== undefined ? { branch: options.branch } : {}),
    }).toString();
    return this.request('GET', query ? `${path}?${query}` : path);
  }
  /** The uncommitted changes of the project folder and of each task worktree that has some. */
  gitChanges = (projectId: string) => this.request<GitWorkingChanges[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/changes`);
  gitStatus = (projectId: string) => this.request<GitStatusSummary>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/status`);
  /** `scope` is 'checkout' or a worktree id from `gitChanges`. */
  gitChangesDiff = (projectId: string, scope: string, path: string) =>
    this.request<GitFilePatch>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/changes/diff?${new URLSearchParams({ scope, path }).toString()}`);
  gitCommit = (projectId: string, sha: string) =>
    this.request<GitCommitDetail>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/commits/${encodeURIComponent(sha)}`);
  gitCommitDiff = (projectId: string, sha: string, path: string) =>
    this.request<GitFilePatch>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/commits/${encodeURIComponent(sha)}/diff?${new URLSearchParams({ path }).toString()}`);
  gitDevelopment = (projectId: string, workItemId: string) =>
    this.request<GitDevelopmentCard>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/developments/${encodeURIComponent(workItemId)}`);
  /**
   * A person commits the files they selected (refused while an agent still works on them). `seen`
   * is each selected file's entry as the person saw it; the server refuses one that changed since.
   */
  gitCommitFiles = (projectId: string, input: { scope: string; paths: string[]; seen: GitFileChange[]; message: string }) =>
    this.request<GitCommitResult>('POST', `/api/projects/${encodeURIComponent(projectId)}/git/commit`, input);
  gitPush = (projectId: string) =>
    this.request<GitSyncState>('POST', `/api/projects/${encodeURIComponent(projectId)}/git/push`, {});
  gitPull = (projectId: string) =>
    this.request<GitSyncState>('POST', `/api/projects/${encodeURIComponent(projectId)}/git/pull`, {});
  gitHostingProviders = () => this.request<GitHostingProviderState[]>('GET', '/api/git-hosting/providers');
  gitHostingStart = (provider: GitHostingProvider, locale?: string) =>
    this.request<GitHostingAuthSession>('POST', '/api/git-hosting/sessions', { provider, ...(locale ? { locale } : {}) });
  gitHostingSession = (id: string) =>
    this.request<GitHostingAuthSession>('GET', `/api/git-hosting/sessions/${encodeURIComponent(id)}`);
  gitHostingCancel = (id: string) =>
    this.request<{ cancelled: boolean }>('DELETE', `/api/git-hosting/sessions/${encodeURIComponent(id)}`);
  gitHostingToken = (token: string, purpose: 'existing' | 'create' = 'existing') =>
    this.request<{ login: string }>('POST', '/api/git-hosting/bitbucket/token', { token, purpose });
  gitHostingWorkspaces = (page = 1) =>
    this.request<{ workspaces: GitHostingWorkspace[]; nextPage: number | null }>('GET', `/api/git-hosting/bitbucket/workspaces?${new URLSearchParams({ page: String(page) })}`);
  gitHostingRepositories = (provider: GitHostingProvider, search = '', page = 1, workspace?: string) =>
    this.request<{ repositories: GitHostingRepository[]; nextPage: number | null }>('GET', `/api/git-hosting/${provider}/repositories?${new URLSearchParams({ search, page: String(page), ...(workspace ? { workspace } : {}) })}`);
  gitHostingCreateRepository = (provider: GitHostingProvider, name: string, workspace?: string) =>
    this.request<GitHostingRepository>('POST', `/api/git-hosting/${provider}/repositories`, { name, ...(workspace ? { workspace } : {}) });
  gitConnectionPreview = (projectId: string, provider: GitHostingProvider, repositoryId: string) =>
    this.request<GitConnectionPreview>('POST', `/api/projects/${encodeURIComponent(projectId)}/git/connection/preview`, { provider, repositoryId });
  gitConnectionConnect = (projectId: string, reviewId: string) =>
    this.request<GitConnectionResult>('POST', `/api/projects/${encodeURIComponent(projectId)}/git/connection`, { reviewId });
  /** A Knowledge Base document's "Developments" section: who wrote it and who built on it. */
  documentDevelopments = (documentId: string) => this.request<GitDocumentDevelopments>('GET', `/api/knowledge/${encodeURIComponent(documentId)}/developments`);

  // MCP servers of the CLIs, and which team agent gets which (Integrations)
  /** What each CLI last listed for the project, and the assignments; it starts no listing. */
  mcp = (projectId: string) =>
    this.request<{ snapshots: Record<ProviderId, McpSnapshot>; assignments: McpAssignment[] }>('GET', `/api/projects/${encodeURIComponent(projectId)}/mcp`);
  /** Asks the CLI again for its servers in this project. */
  refreshMcp = (projectId: string, provider: ProviderId) =>
    this.request<McpSnapshot>('POST', `/api/projects/${encodeURIComponent(projectId)}/mcp/${encodeURIComponent(provider)}/refresh`, {});
  assignMcp = (projectId: string, input: McpAssignInput) =>
    this.request<McpAssignment>('POST', `/api/projects/${encodeURIComponent(projectId)}/mcp/assignments`, input);
  updateMcpAssignment = (projectId: string, id: string, instruction: string) =>
    this.request<McpAssignment>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/mcp/assignments/${encodeURIComponent(id)}`, { instruction });
  removeMcpAssignment = (projectId: string, id: string) =>
    this.request<{ removed: boolean }>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/mcp/assignments/${encodeURIComponent(id)}`);
  // Installing MCP servers (packages/server/src/mcpInstall.ts). A spec sent for a preview carries every filled
  // secret value (header, environment, secret argument) as MCP_SECRET_PLACEHOLDER and an unset row as '', which the
  // preview drops as the install does: the preview then shows what the install runs, and no secret travels for it.
  searchMcpRegistry = (query: string) => this.request<McpRegistrySearch>('POST', '/api/mcp/registry-search', { query });
  mcpPresets = (projectId: string) => this.request<McpPresetView>('GET', `/api/projects/${encodeURIComponent(projectId)}/mcp/presets`);
  prepareSupabaseMcp = (projectId: string, projectRef: string) => this.request<McpServerSpec>('POST', `/api/projects/${encodeURIComponent(projectId)}/mcp/supabase-preset`, { projectRef });
  checkUnityEditor = (projectId: string) => this.request<UnityEditorCheck>('POST', `/api/projects/${encodeURIComponent(projectId)}/mcp/unity-check`, {});
  readmeFillMcp = (projectId: string, input: string) => this.request<McpReadmeFill>('POST', '/api/mcp/readme-fill', { input, projectId });
  previewMcpInstall = (spec: McpServerSpec, providers: ProviderId[]) => this.request<McpPreview>('POST', '/api/mcp/preview', { spec, providers });
  mcpInstalls = () => this.request<McpInstall[]>('GET', '/api/mcp/installs');
  installMcp = (projectId: string, input: McpInstallInput) =>
    this.request<McpInstallResult[]>('POST', `/api/projects/${encodeURIComponent(projectId)}/mcp/install`, input);
  removeMcpInstall = (projectId: string, installId: string) =>
    this.request<McpInstallResult>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/mcp/installs/${encodeURIComponent(installId)}`);
  // A server's tools and their policy in a project (packages/server/src/mcpToolLoad.ts).
  mcpToolPolicy = (projectId: string, provider: ProviderId, server: string) =>
    this.request<McpToolPolicyView>('GET', mcpToolsPath(projectId, provider, server));
  loadMcpTools = (projectId: string, provider: ProviderId, server: string) =>
    this.request<McpToolPolicyView | { error: McpLoadToolsError }>('POST', `${mcpToolsPath(projectId, provider, server)}/load`, {});
  saveMcpToolPolicy = (projectId: string, provider: ProviderId, server: string, input: { mode: McpToolMode; allowed?: string[] }) =>
    this.request<McpToolPolicyView>('POST', mcpToolsPath(projectId, provider, server), input);
  // Project-scoped DBHub: write-only database connection and an explicit read-only connection test.
  dbhub = (projectId: string) => this.request<DBHubView>('GET', `/api/projects/${encodeURIComponent(projectId)}/integrations/dbhub`);
  cloudflare = (projectId: string) => this.request<CloudflareView>('GET', `/api/projects/${encodeURIComponent(projectId)}/integrations/cloudflare`);
  saveCloudflare = (projectId: string, input: { enabled: boolean }) => this.request<CloudflareView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/cloudflare`, input);
  saveDBHub = (projectId: string, input: DBHubInput) => this.request<DBHubView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/dbhub`, input);
  checkDBHub = (projectId: string) => this.request<DBHubView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/dbhub/check`, {});
  // The built-in Context7; its API key is write-only, and saves finish the Antigravity sync.
  context7 = () => this.request<Context7View>('GET', '/api/integrations/context7');
  saveContext7 = (input: Context7Input) => this.request<Context7View>('POST', '/api/integrations/context7', input);
  telegram = () => this.request<TelegramView>('GET', '/api/integrations/telegram');
  saveTelegram = (input: TelegramInput) => this.request<TelegramView>('POST', '/api/integrations/telegram', input);
  testTelegram = () => this.request<TelegramView>('POST', '/api/integrations/telegram/test');
  unlinkTelegram = () => this.request<TelegramView>('POST', '/api/integrations/telegram/unlink');
  externalAccess = () => this.request<{ enabled: boolean; projectIds: string[]; allProjects?: boolean; allowNewProjects: boolean }>('GET', '/api/external-access');
  issueExternalAccess = (input: { projectIds: string[]; allProjects?: boolean; allowNewProjects: boolean }) => this.request<{ enabled: boolean; projectIds: string[]; allProjects?: boolean; allowNewProjects: boolean; token: string }>('POST', '/api/external-access', input);
  revokeExternalAccess = () => this.request<{ enabled: boolean; projectIds: string[]; allProjects?: boolean; allowNewProjects: boolean }>('DELETE', '/api/external-access');

  remote = () => this.request<RemoteView>('GET', '/api/remote');
  saveRemote = (input: RemoteInput) => this.request<RemoteView>('PUT', '/api/remote', input);
  pairRemote = () => this.request<RemoteView>('POST', '/api/remote/pair', {});
  disconnectRemote = () => this.request<RemoteView>('POST', '/api/remote/disconnect', {});
  unpairRemote = () => this.request<RemoteView>('DELETE', '/api/remote');
  phone = () => this.request<PhoneView>('GET', '/api/phone');
  setPhoneEnabled = (enabled: boolean) => this.request<PhoneView>('PUT', '/api/phone', { enabled });
  workspace = (command: import('../../../remote-ui/src/phone/workspace').WorkspaceCommand) =>
    this.request<import('../../../remote-ui/src/phone/workspace').Discussion>('POST', '/api/phone/workspace', command);
  teamMembers = () => this.request<TeamMember[]>('GET', '/api/phone/team');
  teamHistory = (projectId: string) =>
    this.request<{ projectId: string; entries: unknown[] }>('GET', `/api/phone/team-history/${encodeURIComponent(projectId)}`);
  teamInvite = (name: string, projectIds: string[]) => this.request<PhonePairing>('POST', '/api/phone/team', { name, projectIds });
  teamAccess = (id: string, projectIds: string[]) => this.request<TeamMember[]>('PUT', `/api/phone/team/${encodeURIComponent(id)}`, { projectIds });
  teamRevoke = (id: string) => this.request<TeamMember[]>('DELETE', `/api/phone/team/${encodeURIComponent(id)}`);
  createPhonePairing = () => this.request<PhonePairing>('POST', '/api/phone/pairings', {});
  phonePairing = (id: string) => this.request<PhonePairingState>('GET', `/api/phone/pairings/${encodeURIComponent(id)}`);
  decidePhonePairing = (id: string, decision: { accept: boolean; name?: string; comparisonCode?: string }) =>
    this.request<PhoneView>('POST', `/api/phone/pairings/${encodeURIComponent(id)}/decision`, decision);
  removePhone = (id: string) => this.request<PhoneView>('DELETE', `/api/phone/devices/${encodeURIComponent(id)}`);
  removeAllPhones = () => this.request<PhoneView>('DELETE', '/api/phone/devices');
  projectTelegram = (projectId: string) => this.request<TelegramView>('GET', `/api/projects/${encodeURIComponent(projectId)}/integrations/telegram`);
  saveProjectTelegram = (projectId: string, input: TelegramInput) => this.request<TelegramView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/telegram`, input);
  testProjectTelegram = (projectId: string) => this.request<TelegramView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/telegram/test`);
  unlinkProjectTelegram = (projectId: string) => this.request<TelegramView>('POST', `/api/projects/${encodeURIComponent(projectId)}/integrations/telegram/unlink`);
  // The built-in image tool (packages/server/src/images/service.ts): its switch, and whether Codex can make the images now.
  images = () => this.request<ImagesView>('GET', '/api/integrations/images');
  saveImages = (input: ImagesInput) => this.request<ImagesView>('POST', '/api/integrations/images', input);
  documents = () => this.request<DocumentsView>('GET', '/api/integrations/documents');
  saveDocuments = (input: { enabled: boolean }) => this.request<DocumentsView>('POST', '/api/integrations/documents', input);

  // Agent Hub
  cortex = () => this.request<CortexStatus>('GET', '/api/chat/cortex');
  chats = (projectId: string) => this.request<ChatConversation[]>('GET', `/api/projects/${encodeURIComponent(projectId)}/chat`);
  chat = (conversationId: string) => this.request<{ conversation: ChatConversation; messages: ChatMessage[]; tasks?: ChatTask[]; nextStep?: ChatNextStep | null }>('GET', `/api/chat/${encodeURIComponent(conversationId)}`).then((answer) => {
    this.onChatMessages?.(answer.messages);
    return answer;
  });
  planChatNextStep = (messageId: string, autonomy?: Autonomy) => this.request<ChatTask>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/plan`, autonomy ? { autonomy } : {});
  sendChat = (projectId: string, input: { message: string; queue?: boolean; conversationId?: string; taskId?: string; agentId?: string | null; skillId?: string | null; provider?: string | null; model?: string | null; effort?: string | null; autonomy?: Autonomy; workMode?: WorkMode; attachmentIds?: string[]; learnIntent?: boolean }) =>
    this.request<{ conversation: ChatConversation; messages: ChatMessage[] }>('POST', `/api/projects/${encodeURIComponent(projectId)}/chat`, input);
  deleteChat = (conversationId: string) => this.request<{ deleted: string }>('DELETE', `/api/chat/${encodeURIComponent(conversationId)}`);
  stopChat = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/cancel`, {});
  pushChat = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/push`, {});
  reorderChatQueue = (conversationId: string, messageIds: string[]) => this.request<{ messages: ChatMessage[] }>('POST', `/api/chat/${encodeURIComponent(conversationId)}/queue-order`, { messageIds });
  /** The final answer of a consult round that has none, from the views that came in (by the round's draft). */
  finishRound = (draftId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(draftId)}/finish-round`, {});
  /** Every card of a reply that is not on the board yet, the ones a card waits for first. */
  createAllChatProposals = (messageId: string) =>
    this.request<{ message: ChatMessage; created: Array<{ id: string; title: string }> }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/proposals`, {});
  hubSettings = (projectId: string) => this.request<HubSettingsInfo>('GET', `/api/projects/${encodeURIComponent(projectId)}/hub-settings`);
  updateHubSettings = (projectId: string, patch: Partial<HubTaskSettings>) => this.request<HubTaskSettings>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/hub-settings`, patch);
  boardDecisions = (projectId: string, excludeConversationId?: string) =>
    this.request<{ items: BoardDecisionItem[]; paused?: boolean }>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/board-decisions${excludeConversationId ? `?excludeConversationId=${encodeURIComponent(excludeConversationId)}` : ''}`,
    );
  actBoardDecision = (projectId: string, workItemId: string, action: BoardDecisionAction) =>
    this.request<{ ok: true; result?: unknown }>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/board-decisions/${encodeURIComponent(workItemId)}/action`,
      action,
    );
  chooseTask = (taskId: string, autonomy: Autonomy) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/choose`, { autonomy });
  unblockTask = (taskId: string, choice: number | 'retry' | 'stop' | 'more_runs' | { instruction: string; label?: string }, expectedRecovery?: RecoveryBinding) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/unblock`, { choice, expectedRecovery });
  answerTask = (taskId: string, answer: 'yes' | 'no' | 'merge_only', options?: { roadmapProposalIds: string[]; roadmapVersion: number }) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/answer`, { answer, ...options });
  dismissTask = (taskId: string) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/dismiss`, {});
  /** Cancels a task before its work starts; the server refuses it after that. */
  cancelTask = (taskId: string) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/cancel`, {});
  continueTask = (taskId: string) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/continue`, {});
  /** Undoes a level-2 recovery step from its hub note (recovery.checkpoint event id). */
  undoRecoveryStep = (taskId: string, checkpointEventId: number) => this.request<ChatTask>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/recovery/undo`, { checkpointEventId });
  createChatProposal = (messageId: string, index: number) =>
    this.request<{ message: ChatMessage; workItem: { id: string; title: string }; created?: Array<{ id: string; title: string }> }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/proposals/${index}`, {});
  /** Applies exactly the structured card the owner reviewed, including its original acknowledgement. */
  applyAgentProposal = (messageId: string, approvalHash: string | undefined) => this.request<{ message: ChatMessage; agent: ServerAgent }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/agent/apply`, { approvalHash });
  createAgentFromProposal = (messageId: string, input: { agent: AgentInput; skills: Array<{ skillId: string; mode: 'mandatory' | 'dynamic' }>; mcp?: Array<{ serverName: string; instruction: string }> }) =>
    this.request<{ message: ChatMessage; agent: ServerAgent }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/agent`, input);
  dismissAgentProposal = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/agent/dismiss`, {});
  /** Turns on in the project the teammate a team-fit card proposed. */
  activateAgentFromProposal = (messageId: string) =>
    this.request<{ message: ChatMessage; agent: ServerAgent }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/agent/activate`, {});
  applyLaunchRecipeProposal = (messageId: string) =>
    this.request<{ message: ChatMessage; recipe: Recipe; source: 'repo' | 'settings' }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/launch-recipe`, {});
  dismissLaunchRecipeProposal = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/launch-recipe/dismiss`, {});
  applyWorkflowProposal = (messageId: string) =>
    this.request<{ message: ChatMessage; workflow: ServerWorkflow }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/workflow`, {});
  dismissWorkflowProposal = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/workflow/dismiss`, {});
  applySettingsProposal = (messageId: string, acknowledgement: { errorTicket?: { ticketId: string; status: 'open' | 'resolved' | 'ignored'; expectedFingerprint: string } } = {}) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/settings`, acknowledgement);
  dismissSettingsProposal = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/settings/dismiss`, {});
  applyLearnProposal = (messageId: string, input: { approvalHash: string; target?: LearnTarget; scope?: 'project' | 'team' }) =>
    this.request<{ message: ChatMessage; documentId: string | null; skillId: string | null }>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/learn/apply`, input);
  dismissLearnProposal = (messageId: string) => this.request<ChatMessage>('POST', `/api/chat-messages/${encodeURIComponent(messageId)}/learn/dismiss`, {});
  // The hub's start screen: an agent's prepared ideas (packages/server/src/hubSuggestions.ts).
  /** An open asks for a fill when the pool needs one; `{ fill: false }` only reads (a reload after a batch is over). */
  hubSuggestions = (projectId: string, agentId: string, options?: { fill: false }) =>
    // This GET can start generation, so only its explicitly read-only form may be replayed.
    this.request<HubSuggestionsInfo>('GET', `/api/projects/${encodeURIComponent(projectId)}/hub/suggestions?agentId=${encodeURIComponent(agentId)}${options ? '&fill=false' : ''}`, undefined, {}, undefined, options?.fill === false);
  useHubSuggestion = (projectId: string, suggestionId: string) =>
    this.request<{ used: boolean }>('POST', `/api/projects/${encodeURIComponent(projectId)}/hub/suggestions/${encodeURIComponent(suggestionId)}/use`, {});
  /** Answers at once; the new ideas follow as a `hub.suggestions_ready` event. */
  refreshHubSuggestions = (projectId: string, agentId: string) =>
    this.request<{ ok: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/hub/suggestions/refresh`, { agentId });
  /** The goal of an empty project, saved as its brief. */
  saveHubGoal = (projectId: string, text: string, agentId: string | null) =>
    this.request<{ documentId: string }>('PUT', `/api/projects/${encodeURIComponent(projectId)}/hub/goal`, { text, agentId });

  // Attachments
  /**
   * Uploads a file as it is (the body is its bytes, the name goes percent-encoded in a header).
   * `workItemId` attaches it there at once; `forWorkItem`: for a work item being written; `intake`: the id is a New Project discussion's.
   */
  async uploadAttachment(projectId: string, file: Blob & { name?: string }, options: { workItemId?: string; forWorkItem?: boolean; intake?: boolean } = {}): Promise<Attachment> {
    const query = options.workItemId ? `?workItemId=${encodeURIComponent(options.workItemId)}` : options.forWorkItem ? '?for=work-item' : '';
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/${options.intake ? 'project-intakes' : 'projects'}/${encodeURIComponent(projectId)}/attachments${query}`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': file.type || 'application/octet-stream', 'X-Orqestria-Filename': encodeURIComponent(file.name || 'file') }),
        body: file,
      });
    } catch {
      throw new ApiError(0, 'runtime_unreachable', RUNTIME_UNREACHABLE, null);
    }
    const data = await res.json().catch(() => null) as ({ error?: { code?: string; message?: string; details?: unknown } } & Attachment) | null;
    if (!res.ok) {
      if (!data?.error && [502, 503, 504].includes(res.status)) throw new ApiError(res.status, 'runtime_unreachable', RUNTIME_UNREACHABLE, null);
      throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? (res.status === 413 ? m.shell_file_too_large() : res.statusText), data?.error?.details);
    }
    return data as Attachment;
  }

  /** Uploads an agent picture (the body is the picture itself); the reply is the URL for avatarUrl. */
  async uploadAvatar(picture: Blob): Promise<{ url: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/agents/avatar`, { method: 'POST', headers: this.headers({ 'Content-Type': picture.type || 'application/octet-stream' }), body: picture });
    } catch {
      throw new ApiError(0, 'runtime_unreachable', RUNTIME_UNREACHABLE, null);
    }
    const data = await res.json().catch(() => null) as ({ error?: { code?: string; message?: string; details?: unknown } } & { url: string }) | null;
    if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? res.statusText, data?.error?.details);
    return { url: data!.url };
  }

  private readonly blobs = new Map<string, Promise<string>>();

  /** Authenticated bytes for the PDF renderer; the worker never receives the owner token. */
  async attachmentBytes(id: string): Promise<Uint8Array> {
    const res = await fetch(`${this.baseUrl}/api/attachments/${encodeURIComponent(id)}/content`, { headers: this.headers() });
    if (!res.ok) throw new ApiError(res.status, 'error', res.status === 404 ? m.shell_file_gone() : res.statusText, null);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** An object URL of the file's bytes (the API needs the token, so an <img src> cannot fetch it). */
  attachmentUrl(id: string): Promise<string> {
    let url = this.blobs.get(id);
    if (!url) {
      url = fetch(`${this.baseUrl}/api/attachments/${encodeURIComponent(id)}/content`, { headers: this.headers() }).then(async (res) => {
        if (!res.ok) throw new ApiError(res.status, 'error', res.status === 404 ? m.shell_file_gone() : res.statusText, null);
        return URL.createObjectURL(await res.blob());
      });
      // A failed load may be tried again.
      url.catch(() => this.blobs.delete(id));
      this.blobs.set(id, url);
    }
    return url;
  }

  /** A just-uploaded picture's local preview stands in for its bytes, so it is not fetched again. */
  rememberAttachmentUrl(id: string, url: string): void {
    if (!this.blobs.has(id)) this.blobs.set(id, Promise.resolve(url));
  }

  /** The composer's ×: deletes an upload that was not sent. */
  attachment = (id: string) => this.request<Attachment>('GET', `/api/attachments/${encodeURIComponent(id)}`);
  discardAttachment = (id: string) => this.request<{ removed: string }>('DELETE', `/api/attachments/${encodeURIComponent(id)}`);
  workItemAttachments = (workItemId: string) => this.request<Attachment[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/attachments`);
  adoptAttachments = (workItemId: string, attachmentIds: string[]) => this.request<Attachment[]>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/attachments`, { attachmentIds });
  removeWorkItemAttachment = (workItemId: string, attachmentId: string) =>
    this.request<{ removed: string }>('DELETE', `/api/work-items/${encodeURIComponent(workItemId)}/attachments/${encodeURIComponent(attachmentId)}`);
  /** Screenshots the Preview phase took of the work item's dev server, newest preview first. */
  previews = (workItemId: string) => this.request<Preview[]>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/previews`);

  // The first-launch setup assistant.
  setupWelcome = () => this.request<SetupWelcome>('GET', '/api/setup?view=welcome');
  setupState = () => this.request<SetupState>('GET', '/api/setup');
  setupPrepareTeam = () => this.request<ServerAgent[]>('POST', '/api/setup/team');
  setupInstall = (provider: SetupProviderId) => this.request<SetupInstallJob>('POST', '/api/setup/install', { provider });
  setupInstallJob = (provider: SetupProviderId) => this.request<SetupInstallJob>('GET', `/api/setup/install/${encodeURIComponent(provider)}`);
  setupSignIn = (provider: SetupProviderId) => this.request<SetupSignIn>('POST', '/api/setup/sign-in', { provider });
  setupInstallGit = () => this.request<{ started: boolean }>('POST', '/api/setup/git');
  setupEnvironment = () => this.request<{ status: EnvironmentStatus; job: EnvironmentJob | null }>('GET', '/api/setup/environment');
  setupEnvironmentInstall = () => this.request<EnvironmentJob>('POST', '/api/setup/environment/install');
  setupEnvironmentRepair = () => this.request<EnvironmentJob>('POST', '/api/setup/environment/repair');
  setupProbe = (provider: SetupProviderId) => this.request<SetupProviderState>('GET', `/api/setup/providers/${encodeURIComponent(provider)}`);
  setupFolder = (path: string) => this.request<SetupFolderInfo>('POST', '/api/setup/folder', { path });
  /** Opens the Mac's own folder dialog and answers when the person has chosen or cancelled. */
  setupChooseFolder = (start?: string) => this.request<SetupChosenFolder>('POST', '/api/setup/choose-folder', start ? { start } : {});
  removeIntakeTeamMember = (id: string, agentId: string) => this.request<ProjectIntakeSession>('DELETE', `/api/project-intakes/${encodeURIComponent(id)}/team/${encodeURIComponent(agentId)}`);
  startProjectIntake = () => this.request<ProjectIntakeSession>('POST', '/api/project-intakes', {});
  projectIntake = (id: string) => this.request<ProjectIntakeSession>('GET', `/api/project-intakes/${encodeURIComponent(id)}`);
  sendProjectIntake = (id: string, input: { id: string; message: string; locale: 'en' | 'hu' | 'de'; attachmentIds?: string[] }) => this.request<ProjectIntakeSession>('POST', `/api/project-intakes/${encodeURIComponent(id)}/messages`, input);
  createIntakeProject = (id: string, input: { project: SetupProjectInput; repositorySlug?: string; previewId?: string; launch?: IntakeLaunch }) => this.request<{ projectId: string; conversationId?: string }>('POST', `/api/project-intakes/${encodeURIComponent(id)}/create`, input);
  setupCreateProject = (input: SetupProjectInput) => this.request<SetupCreatedProject>('POST', '/api/setup/project', input);
  projectLead = (projectId: string) => this.request<ProjectLeadView>('GET', `/api/projects/${encodeURIComponent(projectId)}/lead`);
  projectRun = (projectId: string) => this.request<ProjectRunView>('GET', `/api/projects/${encodeURIComponent(projectId)}/run`);
  startProjectRun = (projectId: string, input: ProjectRunInput) => this.request<ProjectRun>('POST', `/api/projects/${encodeURIComponent(projectId)}/run`, input);
  stopProjectRun = (projectId: string) => this.request<ProjectRun>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/run`);
  updateProjectLead = (projectId: string, input: ProjectLeadInput & { expectedRevision: number }) =>
    this.request<ProjectLeadView>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/lead`, input);
  dynamicWorkflow = (projectId: string) => this.request<DynamicWorkflowState>('GET', `/api/projects/${encodeURIComponent(projectId)}/dynamic-workflow`);
  updateDynamicWorkflow = (projectId: string, input: { expectedRevision: number; patch: DynamicSettingsPatch; reason: string }) => this.request<DynamicWorkflowResult>('PATCH', `/api/projects/${encodeURIComponent(projectId)}/dynamic-workflow`, input);
  resetDynamicWorkflow = (projectId: string, input: { expectedRevision: number; reason: string }) => this.request<DynamicWorkflowResult>('POST', `/api/projects/${encodeURIComponent(projectId)}/dynamic-workflow/reset`, input);
  setupComplete = () => this.request<SetupCompletion>('POST', '/api/setup/complete');
  // Open project: plan a finished task (or the main checkout), start it, and control what runs.
  launchOverview = (projectId: string) => this.request<LaunchOverview>('GET', `/api/projects/${encodeURIComponent(projectId)}/launch`);
  /** An agent makes the project openable in an Agent Hub task; an open one is given again (`existing`). */
  launchSetup = (projectId: string) => this.request<{ taskId: string; conversationId: string; existing: boolean }>('POST', `/api/projects/${encodeURIComponent(projectId)}/launch/setup`);
  /** The plan comes with the `digest` that `launchStart` sends back as `planDigest`. */
  launchToolsInstall = (programs: string[]) => this.request<ToolInstallJob>('POST', '/api/launch/tools/install', { programs });
  launchToolsJob = () => this.request<ToolInstallJob>('GET', '/api/launch/tools/install');
  launchPlan = (projectId: string, target: LaunchTargetRef, choices?: Record<string, boolean>) =>
    this.request<LaunchPlan & { digest: string }>('POST', `/api/projects/${encodeURIComponent(projectId)}/launch/plan`, { target, ...(choices ? { choices } : {}) });
  /** 202: the environment is `preparing` when this answers. A 409 means the plan changed since `planDigest`. */
  launchStart = (projectId: string, target: LaunchTargetRef, choices: Record<string, boolean>, commitMessage?: string, planDigest?: string) =>
    this.request<EnvironmentView>('POST', `/api/projects/${encodeURIComponent(projectId)}/launch/start`, {
      target, choices, ...(commitMessage !== undefined ? { commitMessage } : {}), ...(planDigest !== undefined ? { planDigest } : {}),
    });
  launchRetry = (environmentId: string) => this.request<EnvironmentView>('POST', `/api/launch/environments/${encodeURIComponent(environmentId)}/retry`, {});
  launchSkip = (environmentId: string) => this.request<EnvironmentView>('POST', `/api/launch/environments/${encodeURIComponent(environmentId)}/skip`, {});
  launchStop = (environmentId: string) => this.request<EnvironmentView>('POST', `/api/launch/environments/${encodeURIComponent(environmentId)}/stop`, {});
  launchRestart = (environmentId: string) => this.request<EnvironmentView>('POST', `/api/launch/environments/${encodeURIComponent(environmentId)}/restart`, {});
  /** `tab` is `setup` or a service id. */
  launchLog = (environmentId: string, tab: string) =>
    this.request<{ text: string }>('GET', `/api/launch/environments/${encodeURIComponent(environmentId)}/log?tab=${encodeURIComponent(tab)}`);
  launchSendBack = (environmentId: string) => this.request<{ sentBack: boolean; message: string }>('POST', `/api/launch/environments/${encodeURIComponent(environmentId)}/send-back`, {});
  /** The port main mode uses for this project; null goes back to the recipe's. */
  setLaunchPort = (projectId: string, port: number | null) => this.request<{ port: number | null }>('PUT', `/api/projects/${encodeURIComponent(projectId)}/launch/port`, { port });
  launchRecipe = (projectId: string) => this.request<LaunchRecipeState>('GET', `/api/projects/${encodeURIComponent(projectId)}/launch/recipe`);
  /** The body is the recipe itself; the runtime refuses an invalid one (a destructive command included) and says why. */
  saveLaunchRecipe = (projectId: string, recipe: unknown) => this.request<Recipe>('PUT', `/api/projects/${encodeURIComponent(projectId)}/launch/recipe`, recipe);
  /** What detection finds in the project's folder; nothing is saved. */
  detectLaunchRecipe = (projectId: string) => this.request<{ recipe: Recipe | null }>('POST', `/api/projects/${encodeURIComponent(projectId)}/launch/recipe/detect`, {});

  /** Project status reads never trigger remote collection. Monitoring activation is explicit. */
  projectStatus = (projectId: string) => this.request<ProjectStatus>('GET', `/api/projects/${encodeURIComponent(projectId)}/status`);
  refreshProjectStatus = (projectId: string) => this.request<ProjectStatus>('POST', `/api/projects/${encodeURIComponent(projectId)}/status/refresh`, {});
  setProjectStatusMonitoring = (projectId: string, targetId: string, enabled: boolean) => this.request<ProjectStatus>('PUT', `/api/projects/${encodeURIComponent(projectId)}/status/targets/${encodeURIComponent(targetId)}/monitoring`, { enabled });
  configureProjectStatusApplication = (projectId: string, targetId: string, input: { endpoint: string; token?: string }) => this.request<ProjectStatus>('PUT', `/api/projects/${encodeURIComponent(projectId)}/status/targets/${encodeURIComponent(targetId)}/application`, input);
  disconnectProjectStatusApplication = (projectId: string, targetId: string) => this.request<ProjectStatus>('DELETE', `/api/projects/${encodeURIComponent(projectId)}/status/targets/${encodeURIComponent(targetId)}/application`);
  addProjectStatusApplicationTask = (projectId: string) => this.request<{ id: string }>('POST', `/api/projects/${encodeURIComponent(projectId)}/status/application-task`, {});

  // Publish (packages/server/src/publish). One method per route; the shapes are in app/publish/types.ts.
  // A draft is one project, environment and component (`app` unless the project has several packages).
  publishOverview = (projectId: string) => this.request<PublishOverview>('GET', publishPath(projectId));
  /** A read-only capability snapshot; this does not start a run or grant any new access. */
  agentTools = (projectId: string, agentId: string, context: 'chat' | 'task', cortexProvider?: ProviderId) =>
    this.request<AgentToolInventory>('GET', `/api/projects/${encodeURIComponent(projectId)}/agent-tools?agentId=${encodeURIComponent(agentId)}&context=${context}${agentId === 'cortex' && cortexProvider ? `&provider=${encodeURIComponent(cortexProvider)}` : ''}`);
  publishSetupRequest = (projectId: string, requestId: string) =>
    this.request<PublishSetupRequest>('GET', `${publishPath(projectId)}/requests/${encodeURIComponent(requestId)}`);
  mcpSetupRequest = (projectId: string, requestId: string) =>
    this.request<McpSetupRequest>('GET', `${publishPath(projectId)}/mcp-requests/${encodeURIComponent(requestId)}`);
  applyPublishSetupRequest = (projectId: string, requestId: string, requestHash: string, options?: { allowPlainFtp?: true }) =>
    this.request<PublishSetupRequest>('POST', `${publishPath(projectId)}/requests/${encodeURIComponent(requestId)}/apply`, { requestHash, ...(options?.allowPlainFtp ? { allowPlainFtp: true } : {}) });
  rejectPublishSetupRequest = (projectId: string, requestId: string, requestHash: string) =>
    this.request<PublishSetupRequest>('POST', `${publishPath(projectId)}/requests/${encodeURIComponent(requestId)}/reject`, { requestHash });
  /** `revision` is a commit sha; without it the tip of the default branch is analysed (or the analysis already there is reused). */
  startPublishAnalysis = (projectId: string, revision?: string) =>
    this.request<AnalysisRecord>('POST', `${publishPath(projectId)}/analysis`, revision === undefined ? {} : { revision });
  publishAnalysis = (projectId: string, analysisId: string) =>
    this.request<AnalysisRecord>('GET', `${publishPath(projectId)}/analysis/${encodeURIComponent(analysisId)}`);
  /** Opening a draft starts the setup: the server makes the target and starts its analysis the first time. */
  publishDraft = (projectId: string, env: Environment, component: string) =>
    this.request<DraftView>('GET', draftPath(projectId, env, component));
  /** `version` is the draft's, as the last view showed it: a draft changed in another window answers 409 `version_conflict`. */
  answerPublishQuestion = (projectId: string, env: Environment, component: string, questionId: QuestionId, value: PublishAnswer, version: number) =>
    this.request<DraftView>('POST', draftPath(projectId, env, component, 'answers'), { questionId, value, version });
  /** Lets go of the plan kept for the plan screen, so the next view asks the host again (Try Again, Edit Setup… on a blocker). */
  renewPublishPlan = (projectId: string, env: Environment, component: string) =>
    this.request<DraftView>('POST', draftPath(projectId, env, component, 'plan/renew'), {});
  publishBack = (projectId: string, env: Environment, component: string, version: number) =>
    this.request<DraftView>('POST', draftPath(projectId, env, component, 'back'), { version });
  /** The one call that carries a value. It answers the names that are set, never a value. */
  setPublishSecret = (projectId: string, env: Environment, component: string, name: string, value: string) =>
    this.request<{ set: string[] }>('POST', draftPath(projectId, env, component, 'secrets'), { name, value });
  /** Test only: the server reads the project's own `.env`, so no value travels. */
  publishValuesFromLocalEnv = (projectId: string, env: Environment, component: string) =>
    this.request<{ set: string[] }>('POST', draftPath(projectId, env, component, 'values/local-env'), {});

  publishTools = () => this.request<Record<ToolId, ToolStatus>>('GET', '/api/publish/tools');
  installPublishTool = (tool: ToolId) => this.request<InstallJob>('POST', `/api/publish/tools/${encodeURIComponent(tool)}/install`, {});
  publishInstallJob = (jobId: string) => this.request<InstallJob>('GET', `/api/publish/installs/${encodeURIComponent(jobId)}`);
  /** Starts the sign-in, or answers the one still going. */
  startPublishLogin = (tool: ToolId) => this.request<LoginSession>('POST', '/api/publish/logins', { tool });
  publishLogin = (loginId: string) => this.request<LoginSession>('GET', `/api/publish/logins/${encodeURIComponent(loginId)}`);
  /** Get a New Code: the sign-in is stopped and a new one starts, which the answer is (follow it with `publishLogin`). */
  restartPublishLogin = (loginId: string) => this.request<LoginSession>('POST', `/api/publish/logins/${encodeURIComponent(loginId)}/restart`, {});

  validatePublishTarget = (targetId: string) => this.request<ConnectionCheck>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/validate`, {});
  publishSshSetup = (targetId: string) => this.request<SshSetupView>('GET', `/api/publish/targets/${encodeURIComponent(targetId)}/ssh`);
  publishDoSetup = (targetId: string) => this.request<DoSetupView>('GET', `/api/publish/targets/${encodeURIComponent(targetId)}/digitalocean`);
  publishDoAction = (targetId: string, action: DoSetupAction) => this.request<DoSetupView>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/digitalocean/actions`, action);
  publishFileSetup = (targetId: string) => this.request<FileSetupView>('GET', `/api/publish/targets/${encodeURIComponent(targetId)}/files`);
  publishFileAction = (targetId: string, action: FileSetupAction) =>
    this.request<FileSetupView>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/files/actions`, action);
  publishSshAction = (targetId: string, action: SshSetupAction) =>
    this.request<SshSetupView>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/ssh/actions`, action);
  /** A plan to publish a commit (the default branch's tip unless `revision` names one), or to roll the target back. */
  createPublishPlan = (targetId: string, kind: RequestedPlanKind, revision?: string) =>
    this.request<DeploymentPlan>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/plans`, { kind, ...(revision === undefined ? {} : { revision }) });
  publishPlan = (planId: string) => this.request<DeploymentPlan>('GET', `/api/publish/plans/${encodeURIComponent(planId)}`);
  /** Approves the plan the hash names; a plan that changed since answers 409 `plan_changed`. */
  approvePublishPlan = (planId: string, planHash: string) =>
    this.request<DeploymentApproval>('POST', `/api/publish/plans/${encodeURIComponent(planId)}/approve`, { planHash });

  /**
   * Starts the run of an approved plan. The key is the same for the same plan and hash, so a double
   * click (or a retry) gets the first answer again instead of a second run; the server refuses a
   * start without it.
   */
  startPublishRun = (planId: string, planHash: string) =>
    this.request<DeploymentRun>('POST', `/api/publish/plans/${encodeURIComponent(planId)}/runs`, { planHash },
      { 'Idempotency-Key': `publish-run:${planId}:${planHash.slice(0, 16)}` });
  publishRun = (runId: string) => this.request<RunView>('GET', `/api/publish/runs/${encodeURIComponent(runId)}`);
  /** The log lines after the first `after` ones; pass the `next` of the last answer to catch up. */
  publishRunLog = (runId: string, after = 0) => this.request<RunLogPage>('GET', `/api/publish/runs/${encodeURIComponent(runId)}/log?after=${after}`);
  cancelPublishRun = (runId: string) => this.request<DeploymentRun>('POST', `/api/publish/runs/${encodeURIComponent(runId)}/cancel`, {});
  /** Continues the step that waits for the person. */
  resumePublishRun = (runId: string) => this.request<DeploymentRun>('POST', `/api/publish/runs/${encodeURIComponent(runId)}/resume`, {});
  decidePublishStep = (runId: string, stepKey: string, action: StepDecision) =>
    this.request<DeploymentRun>('POST', `/api/publish/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepKey)}/decision`, { action });
  /** The agent's reading of a failed step; `text` is null when the step did not fail or no answer came. */
  explainPublishFailure = (runId: string, stepKey: string) =>
    this.request<{ text: string | null }>('POST', `/api/publish/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepKey)}/explain`, {});
  /** A plan that rolls the run's target back; it is approved and run like any other. */
  createPublishRollbackPlan = (runId: string) => this.request<DeploymentPlan>('POST', `/api/publish/runs/${encodeURIComponent(runId)}/rollback-plan`, {});

  createPublishRule = (input: PublishRuleInput) => this.request<DeploymentRule>('POST', '/api/publish/rules', input);
  /** Automatic go-live: whether finished work goes live on its own, by the project's rules. */
  goLiveStatus = (projectId: string) => this.request<GoLiveStatus>('GET', `/api/projects/${encodeURIComponent(projectId)}/golive`);
  /** One key per click (the route needs one); turning on or off twice is once on the server anyway. */
  setGoLive = (projectId: string, on: boolean) =>
    this.request<GoLiveStatus>('POST', `/api/projects/${encodeURIComponent(projectId)}/golive`, { on }, { 'Idempotency-Key': `golive:${crypto.randomUUID()}` });
  revokePublishRule = (ruleId: string) => this.request<DeploymentRule>('DELETE', `/api/publish/rules/${encodeURIComponent(ruleId)}`);

  // Orqestria servers (server publish/hosting/service.ts): this computer's confirmation and a project's server.
  hostingView = (projectId: string) => this.request<HostingProjectView>('GET', `/api/projects/${encodeURIComponent(projectId)}/hosting`);
  hostingConnect = () => this.request<HostingDeviceRequest>('POST', '/api/hosting/device', {});
  hostingConfirm = (code: string) => this.request<{ confirmed: true }>('POST', '/api/hosting/device/confirm', { code });
  /** Binds one of the licence's servers to the project; `confirm` takes over a server another project uses. Starts nothing. */
  hostingReconnect = (projectId: string, targetId: string, confirm: boolean) =>
    this.request<HostingTargetView>('POST', `/api/projects/${encodeURIComponent(projectId)}/hosting/reconnect`, { targetId, confirm });
  /** A single-use link to buy server places for this computer's licence on orqestria.com. */
  hostingCheckout = () => this.request<{ checkoutUrl: string; expiresAt: string }>('POST', '/api/hosting/checkout', {});
  /** Gives a copied folder its own server link. */
  hostingSeparate = (projectId: string) => this.request<{ separated: true }>('POST', `/api/projects/${encodeURIComponent(projectId)}/hosting/separate`, {});
  /** A release of the project's current commit to its server, or to a new one when `targetId` is null. Starts nothing. */
  hostingPrepareRelease = (projectId: string, targetId: string | null) =>
    this.request<HostingReleasePrepared>('POST', `/api/projects/${encodeURIComponent(projectId)}/hosting/releases`, { targetId });
  /** Starts the approved release; the same draft again reaches the same operation. */
  hostingSubmitRelease = (draftId: string, approvalDigest: string) =>
    this.request<HostingOperationView>('POST', `/api/hosting/releases/${encodeURIComponent(draftId)}/submit`, { approvalDigest });
  hostingOperation = (projectId: string, operationId: string) =>
    this.request<HostingOperationView>('GET', `/api/projects/${encodeURIComponent(projectId)}/hosting/operations/${encodeURIComponent(operationId)}`);

  // Domains (M2): a Live target's own domain. Provider changes are `dns` plans, approved and started with the plan methods above.
  /** The name as typed or pasted; the server normalizes it and answers at once, with the facts still being looked up. */
  createDomainBinding = (targetId: string, domain: string) => this.request<DomainBindingView>('POST', '/api/domain-bindings', { targetId, domain });
  domainBinding = (bindingId: string) => this.request<DomainBindingView>('GET', `/api/domain-bindings/${encodeURIComponent(bindingId)}`);
  /** A `dns` plan for the binding; `wwwMode` only with `redirect` (the way the redirect should end up). */
  createDomainPlan = (bindingId: string, action: DnsAction, wwwMode?: Exclude<WwwMode, 'none'>) =>
    this.request<DeploymentPlan>('POST', `/api/domain-bindings/${encodeURIComponent(bindingId)}/plans`, { action, ...(wwwMode === undefined ? {} : { wwwMode }) });
  /** Check Again (and I've Set It, Check): the watch starts over and the facts are looked up again. */
  checkDomainBinding = (bindingId: string) => this.request<DomainBindingView>('POST', `/api/domain-bindings/${encodeURIComponent(bindingId)}/verify`, {});
  /**
   * Make Primary: the binding becomes the target's primary, with `primary` its address (an apex's own name or its
   * www). An apex already connected answers the redirect plan that turns it; before that it is turned at once.
   */
  makeDomainPrimary = (bindingId: string, primary?: 'apex' | 'www') =>
    this.request<{ binding: DomainBindingView; plan: DeploymentPlan | null }>('POST', `/api/domain-bindings/${encodeURIComponent(bindingId)}/primary`, primary === undefined ? {} : { primary });

  // Security Intelligence
  security = () => this.request<SecurityOverview>('GET', '/api/security');
  syncSecurity = () => this.request<SecurityOverview>('POST', '/api/security/sync', {});
  setSecurityMode = (mode: SecurityMode) => this.request<SecurityOverview>('PUT', '/api/security/mode', { mode });
  setProjectSecurityMode = (projectId: string, mode: SecurityMode) => this.request<SecurityOverview>('PUT', `/api/projects/${encodeURIComponent(projectId)}/security-mode`, { mode });
  addSecuritySource = (input: { name: string; url: string }) => this.request<SecuritySourceView>('POST', '/api/security/sources', input);
  toggleSecuritySource = (id: string, enabled: boolean) => this.request<SecuritySourceView>('PATCH', `/api/security/sources/${encodeURIComponent(id)}`, { enabled });
  removeSecuritySource = (id: string) => this.request<{ deleted: boolean }>('DELETE', `/api/security/sources/${encodeURIComponent(id)}`);
  investigateSecurityFinding = (id: string) => this.request<SecurityFindingView>('POST', `/api/security/findings/${encodeURIComponent(id)}/investigate`, {});
  approveSecurityFinding = (id: string) => this.request<SecurityFindingView>('POST', `/api/security/findings/${encodeURIComponent(id)}/approve`, {});
  dismissSecurityFinding = (id: string) => this.request<SecurityFindingView>('POST', `/api/security/findings/${encodeURIComponent(id)}/dismiss`, {});
  resolveSecurityFinding = (id: string) => this.request<SecurityFindingView>('POST', `/api/security/findings/${encodeURIComponent(id)}/resolve`, {});
}

/** `/api/projects/:id/publish`, the start of the project-scoped Publish routes. */
function publishPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/publish`;
}

/** A draft's route, with its component in the query (the server's default is `app`), and what is done to it. */
function draftPath(projectId: string, env: Environment, component: string, action = ''): string {
  return `${publishPath(projectId)}/drafts/${encodeURIComponent(env)}${action ? `/${action}` : ''}?component=${encodeURIComponent(component)}`;
}

// --- Open project (the shapes of packages/server/src/launch/{recipe,plan,service,store}.ts) ---

export interface RecipeStep { id: string; label?: string; run: string[]; when?: 'always' | 'migrations' | `changed:${string}` }
export interface ReadyCheck { http?: string; port?: boolean; log?: string }
export interface RecipeService { id: string; label?: string; run: string[]; kind?: 'web' | 'queue' | 'scheduler' | 'other'; ready?: ReadyCheck }
export interface RecipeTarget { name: string; url: string }
export interface RecipeDatabase { migrations: string; connection?: 'sqlite' | 'mysql' | 'pgsql'; path?: string; pendingCheck?: { run: string[]; pattern: string } }
export interface Recipe { url?: string; mainPort?: number; env: Record<string, string>; steps: RecipeStep[]; services: RecipeService[]; database?: RecipeDatabase; taskMode?: { blankEnv: string[] }; targets: RecipeTarget[]; readyTimeoutSeconds?: number }
export type RecipeSource = 'repo' | 'settings' | 'detected';
/** The recipe as `GET …/launch/recipe` answers: `editable` is false while the repo's own recipe file is in charge. */
export interface LaunchRecipeState { recipe: Recipe | null; source: RecipeSource | null; editable: boolean }

export type LaunchTargetRef = { kind: 'task'; workItemId: string } | { kind: 'main' };
export type LaunchToolId = 'node' | 'pnpm' | 'yarn' | 'bun' | 'php' | 'android';
export interface MissingProgram { binary: string; tool: LaunchToolId | null; choices?: string[] } // choices: copies several installed apps carry
export interface ToolInstallJob {
  programs: string[];
  tools: LaunchToolId[];
  state: 'running' | 'succeeded' | 'failed';
  lines: string[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface PlanCheck { id: string; label: string; ok: boolean; detail?: string }
export type StepAction =
  | { type: 'write-env'; overrides: Record<string, string> }
  | { type: 'copy-env-files'; files: string[] }
  | { type: 'clone-deps'; dirs: string[] }
  | { type: 'copy-db'; recreate: boolean }
  | { type: 'git-commit' }
  | { type: 'git-stash' }
  | { type: 'git-checkout'; branch: string }
  | { type: 'git-pull' }
  | { type: 'run'; argv: string[] };
export interface PlanStep { id: string; label: string; reason: string; on: boolean; toggle: boolean; changedByTask: boolean; action: StepAction }
export interface PlanService {
  id: string;
  label: string;
  argv: string[];
  kind: 'web' | 'queue' | 'scheduler' | 'other';
  on: boolean;
  toggle: boolean;
  reason: string | null;
  changedByTask: boolean;
  ready: ReadyCheck | undefined;
}
export interface LaunchPlan {
  target: LaunchTargetRef;
  title: string;
  cwd: string;
  branch: string | null;
  aheadOfMain: number | null;
  ports: Record<string, number>;
  url: string | null;
  recipeSource: RecipeSource;
  database: { mode: 'shared' | 'copy' | 'none'; migrations: string[]; copyName: string | null; recreate: boolean };
  checks: PlanCheck[];
  steps: PlanStep[];
  services: PlanService[];
  lines: string[];
  warnings: string[];
  blockers: string[];
  alreadyServing: boolean;
  /** Programs the recipe runs that are not installed; `tool` is what Orqestria installs it with, null when the person has to. */
  missingPrograms: MissingProgram[];
  /** SHA-256 (hex) of what will run; `start` refuses a plan that changed since the person saw it. */
  digest?: string;
}

export type EnvState = 'stopped' | 'preparing' | 'running' | 'failed';
export interface StepView { id: string; label: string; status: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; durationMs: number | null }
export interface ServiceView { id: string; label: string; status: 'pending' | 'starting' | 'ready' | 'failed' | 'stopped'; pid: number | null; url: string | null; window?: true }
export interface EnvironmentView {
  id: string;
  projectId: string;
  workItemId: string | null;
  mode: 'task' | 'main';
  state: EnvState;
  url: string | null;
  ports: Record<string, number>;
  steps: StepView[];
  services: ServiceView[];
  failedStep: string | null;
  error: string | null;
  sendBack: 'request_changes' | 'note' | null;
  /** Skip can leave the failure out: never for the service the app is. */
  skippable: boolean;
  /** A main start's failure went to the Agent Hub task that makes the project openable. */
  handedTo: { taskId: string; conversationId: string } | null;
  database: { name: string } | null;
  startedAt: string | null;
}
export type LaunchTargetView =
  | { kind: 'task'; workItemId: string; title: string; state: 'waiting_approval' | 'done'; finishedAt: string; environmentId: string | null }
  | { kind: 'main'; branch: string; environmentId: string | null }
  | { kind: 'remote'; name: string; url: string };
/** `recipeError` says why the project's recipe could not be read (then `recipe` is null). */
/** `setup` is the open Agent Hub task in which an agent makes the project openable (`choosing`: it waits for the person). */
export interface LaunchOverview { targets: LaunchTargetView[]; environments: EnvironmentView[]; recipe: { source: RecipeSource } | null; recipeError?: string; setup: { taskId: string; conversationId: string; status: string } | null }

/** The steps the owner allowed in addition under the Autonomous default (server workflow/allowances.ts). */
export type AllowanceId = 'lead_swap_in_team' | 'direction_decisions' | 'worktree_cleanup' | 'test_environment_access';
export interface ProjectLeadInput {
  agentId: string | null;
  autonomy: Autonomy;
  instructions: string;
  allowances?: AllowanceId[];
}
export interface LeadModelChoice {
  provider: 'claude-code' | 'codex' | 'antigravity'; model: string; effort: string | null; reason: string; evidence: string[];
}
export interface TaskModelAllocation { default?: LeadModelChoice; phases?: Record<string, LeadModelChoice> }
export interface LeadAllocation extends TaskModelAllocation {
  decisionId: string; projectId: string; taskId: string; leadAgentId: string | null; revision: number; workVersion: number; workFingerprint: string;
}
export interface LeadResourceSnapshot {
  observedAt: string;
  executionAllowance: { original: number; granted: number; spent: number; remaining: number; completionReserved: number } | null;
  observedUsage: { source: 'local_dispatches'; sampleCount: number; reported: number; inputTokens: number | null; outputTokens: number | null; reportedCostUsd: number | null; billedCostUsd: null };
  activeReservations: string[];
  advisoryQuota: Array<{ provider: string; advisoryQuota: { freshness: 'measured' | 'stale' | 'unknown'; observedAt: string | null; source: string | null; effectiveConcurrency: number } }>;
  estimate: { minimumSamples: number; remainingWorkCount: null; groups: Array<{ provider: string; model: string; phase: string; sampleCount: number; confidence: 'low' | 'observed'; observedFrom: string; observedTo: string; inputTokens: {min: number; max: number} | null; outputTokens: {min: number; max: number} | null; reportedCostUsd: {min: number; max: number} | null; durationMs: {min: number; max: number} | null }> };
}
/** A project run (server projectRun.ts) and how far its frozen scope is proven (roadmap/runScope.ts). */
export interface ProjectRun {
  id: string; status: 'active' | 'stopped' | 'done'; startedAt: string; deadline: string; budget: number; spent: number;
  scopeItemIds: string[]; mustAdded: string[]; ownerOnlyCriterionIds: string[];
  paidServers: string[]; paidCaps: Record<string, number>; paidCalls: Record<string, number>;
  ideateSpent?: number; ideateDone?: boolean;
  stoppedReason?: 'deadline' | 'budget' | 'done' | 'person' | 'failed';
  stoppedAt?: string;
}
export interface ProjectRunView {
  run: ProjectRun | null;
  progress: { total: number; verified: number; ownerOnly: { total: number; confirmed: number }; withoutCriteria: string[]; state: 'open' | 'done_pending_owner' | 'done' } | null;
}
export interface ProjectRunInput { budget: number; deadline: string; paidServers: string[]; paidCaps: Record<string, number> }

export interface ProjectLeadView {
  operating?: { total: number; tasks: Array<{ id: string; title: string; blocker: string | null; resources: LeadResourceSnapshot }> };
  policy: ProjectLeadInput & { revision: number };
  /** Uses of each allowance in the last 7 days (authority.allowance_used events). */
  allowanceUses?: Partial<Record<AllowanceId, number>>;
  configured: boolean;
  available: boolean;
  defaultAgentId: string | null;
  defaultInstructions: string;
}

export type SetupProjectInput =
  /** `inPlace`: the location is an empty folder that becomes the project folder itself. */
  | { mode: 'new'; name: string; location: string; inPlace?: boolean; description?: string; templateId?: string; agentIds?: string[]; projectLead?: ProjectLeadInput }
  | { mode: 'existing'; path: string; name?: string; description?: string; initGit?: boolean; agentIds?: string[]; projectLead?: ProjectLeadInput };

export interface SetupCreatedProject {
  project: ServerProject;
  briefId: string | null;
  templateIds: string[];
}

export interface SetupCompletion {
  completedAt: string;
  cortex: SetupProviderId | null;
  team: Array<{ id: string; name: string; role: string; provider: SetupProviderId; avatarUrl: string | null }>;
}

export type AttachmentKind = 'image' | 'pdf' | 'document' | 'text' | 'file';

/** A file attached to an Agent Hub message or a work item. */
export interface Attachment {
  id: string;
  projectId: string;
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  /** Characters of text read out of it for the agents; 0 when none could be read. */
  textChars: number;
  createdBy: string;
  createdAt: string;
}

/** A picture the Preview phase took of the work item's dev server (packages/server/src/preview.ts). */
export interface PreviewShot {
  attachment: Attachment;
  position: number;
  /** What the person sees there, as the lead named it. */
  title: string;
  path: string;
  viewport: 'desktop' | 'mobile';
  url: string;
  /** The page's HTTP status; null when it gave none. */
  status: number | null;
  /** What went wrong on the way (a click that failed); the picture shows the page as it was. */
  error: string | null;
}

/** One Preview phase of a work item's run: its report and its pictures. */
export interface Preview {
  /** The report artifact's id. */
  id: string;
  runId: string;
  workItemId: string;
  report: string;
  createdAt: string;
  shots: PreviewShot[];
}

export type BoardDecisionKind = 'approval' | 'blocked' | 'merge' | 'running';

export interface BoardDecisionItem {
  workItemId: string;
  title: string;
  description: string;
  acceptance: string[];
  kind: BoardDecisionKind;
  state: string;
  phase: string | null;
  approvalId: string | null;
  summary: string | null;
  leadName: string | null;
  reviewerNames: string[];
  blockedReason: string | null;
  blockedDetail: BlockDetail | null;
  budgetExhausted: boolean;
  /** For a blocked item, the ways forward its resume takes now; a refused one is no button. */
  actions: Array<'resume' | 'restart'>;
  branch: string | null;
  defaultBranch: string;
  updatedAt: string;
  /** A done item whose last merge attempt did not go in, and why. */
  mergeFailure: 'conflict' | 'tests_failed' | 'checkout_dirty' | null;
}

export type BoardDecisionAction =
  | { action: 'approve'; approvalId?: string; comment?: string }
  | { action: 'request_changes'; approvalId?: string; comment?: string }
  | { action: 'resume'; instruction?: string; maxExecutions?: number; restart?: boolean }
  | { action: 'restart'; instruction?: string }
  | { action: 'integrate'; targetBranch?: string; publish?: boolean }
  | { action: 'cancel' };

/** A CLI a blocked run waits for: held for quota (hold: the runtime's English reason), or its output stopped parsing (hold null). */
export interface WaitingProvider {
  provider: string;
  hold: string | null;
  until: string | null;
  /** Paused by hand: it waits for a person to resume it, not for a time. */
  paused?: true;
  checkFailed?: true;
}

/** Why a run is blocked, as packages/server/src/blockReasons.ts stores it. */
export type BlockDetail =
  | { code: 'worktree_missing' }
  | { code: 'recovery_changed' }
  | { code: 'browser_wait_timed_out' }
  | { code: 'needs_brief'; phase: string }
  | { code: 'waiting_providers'; providers: WaitingProvider[]; agent?: string; refused?: Array<{ provider: string; state: string }> }
  | { code: 'scheduled_followup'; until: string; reason: string; requestId: string; agent: string }
  | { code: 'no_engine'; agent: string; engines: Array<{ provider: string; state: string }> }
  | { code: 'plan_limit'; error: string }
  | { code: 'block_unusable'; block: string; agent: string; problem: string }
  | { code: 'lead_failed'; agent: string; error: string }
  | { code: 'goal_blocked'; phase: string; agent: string; obstacle: string }
  | { code: 'check_unavailable'; check: 'tests'; reason: 'timed_out' | 'not_started'; command: string; minutes?: number }
  | { code: 'execution_failed'; role: 'lead' | 'reviewer'; agent: string; error: string }
  | { code: 'git_pointer_changed'; role: 'lead' | 'reviewer'; agent: string }
  | { code: 'budget_used'; max: number }
  | { code: 'licence' }
  | { code: 'token_budget_used'; scope: 'task' | 'project'; used: number; max: number }
  | { code: 'lead_unavailable'; agent: string | null }
  | { code: 'no_lead' }
  | { code: 'review_rounds'; phase: string; rounds: number; alternative: boolean; findings: string[] }
  | { code: 'review_stagnation'; phase: string; findings: string[] }
  | { code: 'dynamic_reviews_missing'; names: string[] }
  | { code: 'dynamic_final_reviewer_missing' }
  | { code: 'review_repeated'; phase: string; findings: string[] }
  | { code: 'review_decision'; phase: string; questions: string[] }
  | { code: 'lead_question'; agent: string; question: string; class?: 'technical' | 'owner'; ownerField?: string; choices?: Array<{ label: string; means?: string }> }
  /** The agent needs project keys the person has not stored; saving them resumes the run. */
  | { code: 'missing_project_key'; names: string[]; reason: string }
  | { code: 'exchange_limit'; phase: string; rounds: number; findings: string[] }
  /** The suite resets the one database its configuration names; approving that database for the tests resumes the run. */
  | { code: 'tests_database'; command: string; connection: string; database: string }
  | { code: 'tests_desktop_apps'; command: string; refused: string[] }
  | { code: 'tests_no_phase' }
  | { code: 'tests_rounds'; rounds: number; blocked?: string[]; tries?: number; failing?: string[] }
  | { code: 'tryout_rounds'; rounds: number }
  | { code: 'evidence_missing'; rounds: number; criteria: string[] }
  | { code: 'recovery_required'; phase: string; executions: Array<{ state: string; errorClass: string | null }> }
  | { code: 'verification_failed'; check: 'preview' | 'roadmap'; outcome: 'unavailable' | 'failed'; reason: string; artifactId: string }
  | { code: 'verification_source_changed' }
  | { code: 'verification_replay_blocked' }
  | { code: 'completion_verification_missing'; title: string }
  | { code: 'internal'; error: string };

/** An agent that handed its browser tab to the person and waits for their answer (server browser/waits.ts). */
export interface BrowserWait {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  owner: { type: 'work_item'; workItemId: string } | { type: 'chat_reply'; conversationId: string; messageId: string };
  runId: string | null;
  attemptId: string | null;
  tabId: string;
  kind: 'approval' | 'handover' | 'guide_step';
  reason: string;
  cost: string | null;
  startedAt: string;
}

export type { InboxNotice, InboxPage, Notice, NoticeRoute, NoticeSubject } from './notices';
export type { SetupProviderId, SetupProviderState, SetupWelcome, SetupState, EnvironmentPhase, EnvironmentReason, EnvironmentStatus, EnvironmentJob, SetupInstallJob, SetupSignIn, SetupFolderInfo, SetupChosenFolder } from './setup';

/** A work item that did not merge: the integration's state, or the error it threw. */
export type MergeProblem = { title: string; state: string } | { title: string; error: string };

/** Why an Agent Hub task failed (packages/server/src/chatTasks.ts). */
export type TaskFailure =
  | { kind: 'no_cli' }
  | { kind: 'spec_failed' }
  | { kind: 'spec_invalid' }
  | { kind: 'items_failed'; error: string }
  | { kind: 'merge_failed'; branch: string; problems: MergeProblem[] };

/** A screen checked during Preview (packages/server/src/chatTasks.ts). */
export interface NoteScreen {
  title: string;
  path: string;
}

/** A note about a task's progress (packages/server/src/chatTasks.ts); its message's content is the English. */
export type TaskNote =
  | { kind: 'recovery_wait'; title: string; condition: 'dependency' | 'provider' | 'licence' | 'capacity'; subject: string; until: string; nextCheckAt: string }
  /** A work item set aside with a report: the agents could not get it past its block, the rest goes on. */
  | { kind: 'parked'; title: string; why: string }
  | { kind: 'open_points'; title: string; gate: 'review' | 'tests' | 'proof' | 'obstacle'; lines: string[] }
  | { kind: 'allowance_renewed'; title: string; max: number }
  | { kind: 'settled_by_agents'; question: string }
  /** The author of a brief kept new rules from how the work built on it went; documentId: its lessons document in Knowledge. */
  | { kind: 'lessons_learned'; agent: string; count: number; documentId: string }
  /** Human corrections during a task were distilled into module-scoped repository rules (`lessons:repo`). */
  | { kind: 'repo_lessons_learned'; count: number; documentId: string }
  /** A background recovery-to-skill distillation drafted a non-executable project skill awaiting human trust review. */
  | { kind: 'skill_drafted'; skillId: string; name: string; title: string; revises?: true }
  /** The project lead went on by itself; a level-2 step has a checkpoint the person can undo while nothing is committed. */
  | { kind: 'recovery_step'; title: string; level: 1 | 2; label: string; checkpointEventId: number | null; undoable: boolean }
  | { kind: 'recovery_undone'; title: string }
  | { kind: 'allowance_used'; title: string; allowance: AllowanceId; label: string }
  | { kind: 'dynamic_reserve'; title: string; criterion: number }
  | { kind: 'failed'; failure: TaskFailure }
  | { kind: 'not_started' }
  | { kind: 'not_merged' }
  | { kind: 'on_board'; path: 'board' | 'chat'; titles: string[] }
  | { kind: 'start_failed'; title: string; error: string }
  | { kind: 'started'; title: string; lead: string | null; reviewers: string[] }
  | { kind: 'blocked'; title: string; reason: string; block: BlockDetail | null }
  | { kind: 'restarted'; title: string; restart: number; of: number }
  | { kind: 'resumed'; title: string }
  | { kind: 'screenshots'; title: string; count: number; failed: number; decision: boolean; screens?: NoteScreen[] }
  | { kind: 'no_screenshots'; title: string; error: string | null }
  | { kind: 'tryout'; title: string; result: 'sent_back_screen'; screen: string; status: number | null; layout?: true; content?: true }
  | { kind: 'tryout'; title: string; result: 'sent_back_start'; step: string }
  | { kind: 'tryout'; title: string; result: 'app_failing' }
  | { kind: 'tests'; title: string; result: 'passed' | 'failed' | 'none' | 'unsafe' | 'off' | 'not_started' | 'timed_out' | 'stood_in' | 'inherited'; command: string | null }
  | { kind: 'images'; title: string; count: number; agent: string } | { kind: 'design_reference'; title: string; agent: string; reference: string; url: string | null } | { kind: 'design_directions'; title: string; agent: string; names: string[]; winner: string | null; again: boolean }
  | { kind: 'review_insights'; title: string; count: number }
  | { kind: 'done'; title: string; did?: string; left?: string[] }
  | { kind: 'all_done_no_merge' }
  /** The item's branch conflicted with the target in `files` files; a merge-resolution run brings the target in. */
  | { kind: 'merge_conflict'; title: string; branch: string; files: number }
  | { kind: 'merge_problems'; branch: string; problems: MergeProblem[] }
  | { kind: 'merged'; branch: string }
  | { kind: 'opinion_timeout'; agent: string; minutes: number }
  | { kind: 'opinion_skipped'; agent: string; reason: 'stopped' | 'failed' }
  | { kind: 'engine_skipped'; agent: string; skipped: Array<{ provider: string; state: string }>; ranOn: string }
  | { kind: 'spec_retry'; speaker: string; attempt: number; of: number }
  | { kind: 'task_cancelled'; onBoard: boolean }
  | { kind: 'task_continued' }
  /** The speaker drafted the project's goals (Knowledge `project:goals`); the person confirms or changes them there. */
  | { kind: 'goals_drafted'; speaker: string; documentId: string }
  /**
   * choice: the way forward taken, null to try again as it was; speaker: who chose on its own, null
   * for the person; why and assumed: the speaker's reason, and that it decided for lack of information.
   */
  | { kind: 'unblock_chosen'; title: string; choice: string | null; speaker: string | null; why?: string; assumed?: true; notChosen?: string[] }
  | { kind: 'unblock_stopped'; title: string }
  | { kind: 'unblock_view_skipped'; agent: string; speaker: string }
  /** The teammate a lead asked directly answered; the work item goes on with the answer. */
  | { kind: 'lead_answered'; title: string; lead: string; agent: string; question: string }
  /** A structured block an agent could not write twice in a run; the work goes on without it. */
  | { kind: 'block_skipped'; title: string; agent: string; block: string }
  /** What go-live did with the task's work (packages/server/src/golive/service.ts). */
  | { kind: 'published'; environment: 'test' | 'live'; url: string | null; sha: string; subject: string | null; by: 'rules' | 'person' }
  | { kind: 'publish_waiting'; reason: GoLiveWaitReason }
  | { kind: 'publish_failed'; environment: 'test' | 'live' }
  | { kind: 'publish_other_branch'; branch: string }
  | TaskHandoff;

/** The closing card of a task whose work is done (packages/server/src/handoff.ts). */
export interface TaskHandoff {
  kind: 'handoff';
  title: string;
  /** What was built, in the speaker's words. */
  summary: string;
  end:
    | { state: 'merged'; branch: string }
    | { state: 'merge_problems'; branch: string; problems: MergeProblem[] }
    | { state: 'not_merged' }
    | { state: 'no_merge' };
  /** What go-live did after the merge; pending until it says. */
  live:
    | { state: 'pending' }
    | { state: 'published'; url: string | null }
    | { state: 'waiting'; reason: GoLiveWaitReason }
    | { state: 'failed'; environment: 'test' | 'live' }
    | { state: 'other_branch'; branch: string }
    | null;
  /** The acceptance criteria to try; moreSteps: those left for the task card. */
  steps: string[];
  moreSteps: number;
  screens: NoteScreen[];
  tests: Array<{ result: Extract<TaskNote, { kind: 'tests' }>['result']; command: string | null }>;
  tryout: { state: 'ok'; pictures: number } | { state: 'none'; error: string | null } | { state: 'app_failing' } | null;
  reviewers: string[];
  limits: Array<
    | { kind: 'review_notes'; count: number }
    | { kind: 'way_forward'; title: string; choice: string }
    | { kind: 'screens_failed'; count: number }
    | { kind: 'open_point'; title: string; gate: 'review' | 'tests' | 'proof' | 'obstacle'; lines: string[] }
  >;
  workItemId: string | null;
  gitItemId: string | null;
  commit: string | null;
  /** Input and output tokens as the CLIs reported them; null when none did. */
  tokens: number | null;
  /** Who worked on it, leads first. */
  people: string[];
  /** One line per Roadmap criterion the task's work served (server handoff.ts). */
  roadmap?: Array<{ path: string; criterion: string; state: 'proven' | 'waiting' | 'failed' | 'open'; reason: string | null }>;
  /** What the team decided in the person's place, each once; absent when it decided nothing. */
  decided?: HandoffDecision[];
  /** How many review insights went to the Roadmap as ideas; absent when none. */
  learned?: number;
  /** The project's goals are a draft the person has not confirmed yet; absent otherwise. */
  goalsUnconfirmed?: true;
}

/** A way forward a teammate chose on its own at a stuck work item: what, why, whether it assumed for lack of information, and who. */
export interface HandoffDecision {
  title: string;
  choice: string;
  why: string | null;
  assumed: boolean;
  by: string;
}

/** Why merged work waits for the person (packages/server/src/golive/store.ts). */
export type GoLiveWaitReason =
  | { code: 'merge_only' }
  | { code: 'rules'; reason: string; quote: string }
  | { code: 'no_decision' }
  | { code: 'not_covered'; refusal: string }
  | { code: 'test_failed'; runId: string }
  | { code: 'live_failed'; runId: string }
  | { code: 'busy' }
  | { code: 'publish_error' }
  | { code: 'rolled_back' }
  /** Held work comes before it; title: that work's. */
  | { code: 'behind'; title: string };

/** Automatic go-live of a project (packages/server/src/golive/service.ts GoLiveStatus). */
/** An Orqestria server (a VPS of the licence) as the hosting overview shows it (server publish/hosting/contract.ts). */
export interface HostingTargetView {
  targetId: string;
  projectId: string | null;
  hostname: string | null;
  state: 'reserved' | 'provisioning' | 'live' | 'stopped' | 'archived' | 'unknown';
  paymentLock: boolean;
  adminLock: boolean;
  dueAt: string | null;
  graceEndsAt: string | null;
  stoppedAt: string | null;
  archiveEligibleAt: string | null;
}

/** This computer's confirmation, the licence's server places and the project's own servers (publish/hosting/service.ts). */
export interface HostingProjectView {
  device: {
    state: 'unregistered' | 'pending' | 'registered' | 'store_unavailable';
    licenceId: string | null;
    fingerprint: string | null;
    challenge: { challengeId: string; expiresAt: string; accountUrl: string } | null;
  };
  licenceId: string | null;
  overview: {
    licenceId: string;
    quota: { entitled: number; available: number; reserved: number; used: number };
    paymentLock: boolean;
    adminLock: boolean;
    targets: HostingTargetView[];
  } | null;
  project: { projectId: string | null; copyOf: string | null; targets: HostingTargetView[] };
  problem: { reason: string; message: string } | null;
}

/** A release to an Orqestria server as it waits for the person's approval (server publish/hosting/release.ts). */
export interface HostingReleaseDraftView {
  draftId: string;
  licenceId: string;
  projectId: string;
  targetId: string | null;
  kind: 'create' | 'deploy';
  deployAfterCreate: boolean;
  revision: { sha: string };
  settings: { port: number; healthPath: string } | null;
  /** Null while something blocks the release: nothing was built and nothing can be approved. */
  releaseDigest: string | null;
  approvalDigest: string | null;
  size: number | null;
  blockers: Array<{ code: string; params?: Record<string, string | number> }>;
  warnings: Array<{ code: string; params?: Record<string, string | number> }>;
}

/** Preparing a release: the project is still being read, or the draft is there. */
export type HostingReleasePrepared = { state: 'analysing' } | { state: 'ready'; draft: HostingReleaseDraftView };

/** An operation on an Orqestria server as orqestria.com reports it (server publish/hosting/contract.ts). */
export interface HostingOperationView {
  operationId: string;
  targetId: string;
  kind: string;
  status: 'awaiting_artifact' | 'accepted' | 'running' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  step: string | null;
  updatedAt: string;
  errorCode: string | null;
  retryAt: string | null;
}

export interface HostingDeviceRequest {
  challengeId: string;
  expiresAt: string;
  accountUrl: string;
  fingerprint: string;
}

export interface GoLiveStatus {
  /** unavailable: no Live release yet; unanswered: the one-time question was never answered. */
  state: 'on' | 'off' | 'unanswered' | 'unavailable';
  /** The project's go-live rules in the Knowledge Base, once they exist. */
  documentId: string | null;
  /** Turning it on also lets Test create Vercel's access key for automatic checks. */
  testAccessKey: boolean;
}

export interface WorkItemProposal {
  title: string;
  type: 'task' | 'bug' | 'spike' | 'epic';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  description: string;
  acceptance: string[];
  /** Workflow key chosen by the agent (`task`, `small`, `bug`, `spike`, `epic`, or `wf_…`); null/omitted uses the type's default. */
  workflow?: string | null;
  /** The teammate who should lead it, as the agent wrote it. */
  lead?: string | null;
  /** The lead it gets on the board: named by the agent or picked by Cortex by role; absent while not decided. */
  leadAgentId?: string | null;
  /** Titles of the work items it waits for (absent on cards from before, until Cortex reads them). */
  dependsOn?: string[];
  /** On the board, in the Backlog: what it needs that is not on the board yet. */
  waitingFor?: string[];
  /** The messages of the conversation it carries into its work item, most important first; absent until Cortex chose them. */
  context?: Array<{ messageId: string; why: string }>;
  workItemId: string | null;
}

/** A new team agent Cortex proposed in a reply; the card picks its portrait from `gender`. */
export interface AgentProposalSelection { agent: Pick<AgentInput, 'name' | 'role' | 'provider' | 'preferredModel' | 'preferredEffort' | 'roleKinds' | 'persona'>; skills: Array<{ skillId: string; mode: 'mandatory' | 'dynamic' }>; mcp: Array<{ serverName: string; instruction: string }> }
export interface AgentProposal {
  kind: 'agent';
  structured?: AgentProposalSelection;
  approvalHash?: string;
  update?: { agentId: string; expectedHash: string; modelSelection?: { before: AgentInput['modelSelection']; after: AgentInput['modelSelection'] }; before: AgentProposalSelection; after: AgentProposalSelection; patch: Partial<AgentProposalSelection['agent']>; skills?: AgentProposalSelection['skills']; mcp?: AgentProposalSelection['mcp'] };
  name: string;
  role: string;
  /** The kinds of work Cortex gave it (older runtimes leave it out). */
  roleKinds?: RoleKind[];
  provider: AgentInput['provider'];
  preferredModel: string | null;
  /** One of the model's effort levels; null for the CLI's own (older runtimes leave it out). */
  preferredEffort?: string | null;
  gender: 'w' | 'm' | null;
  persona: NonNullable<AgentInput['persona']>;
  /** Skill names as Cortex wrote them, matched against the catalog by the card. */
  skills: Array<{ name: string; mode: 'mandatory' | 'dynamic' }>;
  /** MCP servers of its CLI in the conversation's project, each with what the agent uses it for (older runtimes leave it out). */
  mcp?: Array<{ server: string; instruction: string }>;
  /** A teammate who is off in the project, proposed for a framework no active agent covers, instead of a new agent. */
  activate?: { agentId: string; framework: string };
  /** The agent it became: created, or turned on in the project. */
  agentId: string | null;
  dismissed: boolean;
}

/** A launch recipe for "Open project" proposed in the Agent Hub. */
export interface LaunchRecipeProposal {
  kind: 'launch_recipe';
  recipe: Recipe;
  applied: boolean;
  source: 'repo' | 'settings' | null;
  dismissed: boolean;
}

/** A workflow proposed in the Agent Hub (`key` updates an existing workflow, null creates a new one). */
export interface WorkflowProposal {
  kind: 'workflow';
  key: string | null;
  workflow: WorkflowInput;
  savedKey: string | null;
  dismissed: boolean;
}

/** The Board switches a settings card may change. */
export interface BoardSwitches { reviewColumn?: boolean; deployColumn?: boolean }

/** A Dynamic settings or Board switch change an agent asked for; nothing changes until the person applies it. */
export interface SettingsProposal {
  kind: 'settings';
  errorTicket?: { ticketId: string; before: 'open' | 'resolved' | 'ignored'; after: 'open' | 'resolved' | 'ignored'; expectedFingerprint: string; reason: string };
  /** The settings when proposed and what they become; reset: back to the built-in. */
  dynamic?: { reset: boolean; expectedRevision: number; reason: string; before: DynamicSettings; after: DynamicSettings };
  /** The switches asked for, and their values when proposed. */
  board?: { changes: BoardSwitches; before: BoardSwitches };
  applied: boolean;
  dismissed: boolean;
}

export type LearnTarget =
  | {
      kind: 'repo_rule';
      title: string;
      why: string;
      modulePath: string;
      rule: string;
      files: string[];
      replaceRuleId?: string | null;
    }
  | {
      kind: 'decision';
      title: string;
      why: string;
      questionId: string;
      decisionClass: 'mechanical' | 'taste' | 'technical_direction' | 'direction';
      choice: string;
      supersedes?: { decisionId: string; version: number } | null;
    }
  | {
      kind: 'author_rule';
      title: string;
      why: string;
      author: string;
      briefKind: 'task_spec' | 'document' | 'finding';
      rule: string;
      example?: string | null;
    }
  | {
      kind: 'skill';
      title: string;
      why: string;
      name: string;
      description: string;
      body: string;
      agents?: string[];
      updateSkillId?: string | null;
    };

export interface LearnProposal {
  kind: 'learn';
  target: LearnTarget;
  approvalHash: string;
  applied: boolean;
  dismissed: boolean;
  savedDocumentId?: string | null;
  savedSkillId?: string | null;
}

/** Why a reply failed, said in the UI's language; the CLI is the message's provider. */
export type ReplyFailure =
  | { kind: 'rate_limited' | 'quota_exhausted' | 'auth' | 'check_failed' | 'permission_denied' | 'isolation_unavailable' | 'not_installed' | 'timeout' | 'network' }
  // A reply that came but could not be read; `limit`: the longest one read (too long); `detail`: the first line it began with (not JSON).
  | { kind: 'invalid_output'; reason?: 'empty' | 'not_json' | 'too_long'; length?: number; limit?: number; detail?: string }
  | { kind: 'model_unsupported'; model: string | null }
  // `cause`: why it failed before the CLI ran, when Orqestria knows.
  // `detail`: what the CLI itself said about the failure, one line, credentials masked.
  | { kind: 'unknown'; exitCode: number | null; cause?: 'run_setup' | 'workdir_missing'; detail?: string }
  // A consulted teammate whose CLIs were all out of quota: the round went on without its view.
  | { kind: 'quota_skipped' }
  | { kind: 'interrupted' }
  | { kind: 'provider_skipped'; providers: WaitingProvider[] };

/** A teammate a speaker's draft consults, and what it asks them. */
export interface ConsultAsk {
  agentId: string;
  agent: string;
  question: string;
}

/** A message's part in a consult round: the speaker's draft, a teammate's view of it, or the speaker's final answer. */
export type ChatRound =
  | { step: 'draft'; ask: ConsultAsk[]; autonomy: Autonomy; stopped?: boolean }
  | { step: 'view'; of: string }
  | { step: 'final'; of: string };

export interface ChatNextStep {
  kind: 'plan';
  messageId: string;
}

export interface ChatMessage {
  modelSelection?: ModelSelectionDecision | null;
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  author: string;
  agentId: string | null;
  content: string;
  /** 'waiting': every CLI of the agent is out of quota; the reply answers by itself once one is back. */
  status: 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  /** Why the reply failed, for the UI's language (error is its English); replies that failed before 2026-10-21 have none. */
  failure?: ReplyFailure | null;
  provider: string | null;
  model: string | null;
  skillId: string | null;
  /** The skills the reply said it drew on, by name (older runtimes leave it out). */
  activeSkills?: string[];
  proposals: WorkItemProposal[];
  /** A new team agent Cortex proposed (older runtimes leave it out). */
  agentProposal?: AgentProposal | null;
  /** A launch recipe proposed for "Open project" (older runtimes leave it out). */
  launchRecipeProposal?: LaunchRecipeProposal | null;
  /** A workflow proposed in the Agent Hub (older runtimes leave it out). */
  workflowProposal?: WorkflowProposal | null;
  /** A settings change waiting for the person's click (older runtimes leave it out). */
  settingsProposal?: SettingsProposal | null;
  /** An institutional memory card (`orqestria-learn`) waiting for the person's review and approval. */
  learnProposal?: LearnProposal | null;
  /** The ideas this reply proposed for the Roadmap, whatever became of them. */
  roadmapIdeas?: RoadmapIdeaProposal[];
  /** A guest expert's reply: 'person' when the person @-mentioned it, else who mentioned it. */
  invitedBy: string | null;
  /** The effort level the reply ran with; null when the CLI picked. */
  effort: string | null;
  /** 'note': a line about a task's progress, written by Orqestria. */
  kind?: 'message' | 'note';
  /** A note's kind and fields, said in the UI's language; notes written before 2026-10-19 have only content. */
  note?: TaskNote | null;
  /** The Agent Hub task the message belongs to. */
  taskId?: string | null;
  /** Its part in a consult round (older runtimes leave it out). */
  round?: ChatRound | null;
  /** The titles of work items it proposed past its limit (older runtimes leave it out). */
  proposalOverflow?: string[];
  /** Files the person sent with the message, the pictures an agent made during a reply, or those a note shows (older runtimes leave it out). */
  attachments?: Attachment[];
  /** A waiting reply: when it continues (the earliest of its CLIs back); null when no CLI said (older runtimes leave it out). */
  waitUntil?: string | null;
  /** A waiting reply: the CLIs it waits for (older runtimes leave it out). */
  waitProviders?: WaitingProvider[];
  /** A waiting reply that waits for a licence key, not for a CLI. */
  waitLicence?: boolean;
  queued?: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface ChatConversation {
  id: string;
  projectId: string;
  agentId: string | null;
  title: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastMessage: string;
  running: boolean;
  /** A task of the conversation waits for the person. */
  waiting?: boolean;
  /** An agent works in it: a reply, or a task that plans, runs or merges. */
  working?: boolean;
}

export type Autonomy = 'auto' | 'autonomous' | 'approval';
/** How much ceremony a task given in the Hub gets (the server's WORK_MODES). */
export type WorkMode = 'team' | 'quick';
export type ReviewStrictness = 'lenient' | 'balanced' | 'strict' | 'maximalist';

/** The Agent Hub task settings of a project (the composer's gear). */
export interface HubTaskSettings {
  /** Ask how to carry a task through, or go on with the composer's autonomy level. */
  onTask: 'ask' | 'go';
  planningOpinions: number;
  reviewRounds: number;
  restarts: number;
  strictness: ReviewStrictness;
  mergeAtEnd: boolean;
  /** null: the repository's main branch. */
  mergeBranch: string | null;
}

export interface HubSettingsInfo {
  settings: HubTaskSettings;
  defaults: HubTaskSettings;
  limits: Record<'planningOpinions' | 'reviewRounds' | 'restarts', [number, number]>;
  branches: { branches: string[]; main: string };
}

export interface TaskAssignee {
  allocation?: TaskModelAllocation;
  agent: string;
  provider?: string;
  model?: string | null;
  effort?: string | null;
}

/** How much checking a work item gets (the runtime's `Weight`, workItems.ts). */
export type Weight = 'light' | 'normal' | 'heavy';
/** What raised a weight to heavy on its own (the runtime's `WeightRaise`). */
export type WeightRaise = 'repeated_finding' | 'failed_attempt' | 'block' | 'sensitive_path' | 'external_effect';
/** What a reviewer seat does (the runtime's `Mode`, workflow/steps.ts). */
export type Mode = 'verify' | 'challenge' | 'ideate'; export interface Responsibility { area: string; owner: string; reviewer: string; evidence: string }

export interface TaskSpecPart {
  type?: ServerCard['type'];
  title: string;
  description: string;
  acceptance: string[];
  lead: TaskAssignee | null;
  reviewers: TaskAssignee[];
  dependsOn: number[];
  workflow?: string | null;
  weight?: Weight;
  weightReason?: string;
}

/** A way forward for a stuck work item: the button's label, what the lead is told, and what it costs or gives up (when the speaker said). */
export interface UnblockChoice {
  label: string;
  instruction: string;
  cost?: string;
  /** `reason`, for the person: what this way gains and gives up. `recommended`: the lead's own pick on its question for the owner. */
  reason?: string; recommended?: true;
}

/** A stuck work item waits for the person: the speaker's ways forward (none: try again), and whether it found it serious. */
export type TaskMachineReason =
  | { kind: 'completion_missing' | 'completion_handoff' | 'completion_merge' | 'planning_unknown' | 'recovery_changed' | 'recovery_wait_expired' | 'design_choice' }
  /** `missing`: the agreed outcomes the epic still has no proof for, in the person's words. */
  | { kind: 'dynamic_business'; missing?: string[] }
  | { kind: 'completion_run' | 'completion_requirements' | 'completion_evidence' | 'completion_preview' | 'completion_cleanup'; title: string }
  | { kind: 'budget_used'; max: number }
  | { kind: 'recovery_dependency_stuck'; title: string; unmerged?: boolean }
  | { kind: 'token_budget_used'; scope: 'task' | 'project'; used: number; max: number };

export interface RecoveryBinding {
  runId: string; workItemId: string; attemptId: string | null; caseKey: string; inputHash: string; operationGeneration: number;
}

export interface UnblockQuestion {
  hostReason?: { kind: 'level2_refused'; refusal: 'risky' | 'owner' | 'criteria' | 'obligation' | 'outcome' } | { kind: 'scope_unverified' } | { kind: 'owner_decision'; reason: 'live_data' | 'publish' | 'money' | 'access' | 'irreversible_publish' | 'privacy' | 'legal' | 'policy' | 'scope' | 'direction' | 'irreversible_risk' };
  stopReason?: 'owner_decision' | 'recovery_exhausted' | 'technical_stop';
  /** The business field that makes the stop the person's (or asked: they said they want to decide it). */
  ownerField?: string;
  waitingForAgentId?: string;
  recovery?: RecoveryBinding;
  block?: BlockDetail;
  kind: 'unblock';
  businessCheck?: true;
  text: string;
  workItemId: string | null;
  resumePlanning?: 'consulting' | 'specifying';
  title: string;
  speaker: string;
  choices: UnblockChoice[];
  serious: boolean;
  why: string | null;
  machineReason?: TaskMachineReason;
  /** One plain sentence: what happens if the person does not decide. */
  ifUndecided?: string;
}

export interface ChatTask {
  id: string;
  conversationId: string;
  speakerAgentId: string | null;
  originMessageId: string | null;
  title: string;
  summary: string;
  consult: string[];
  path: 'chat' | 'board' | null;
  autonomy: Autonomy;
  status: 'choosing' | 'consulting' | 'specifying' | 'awaiting_start' | 'created' | 'running' | 'unblocking' | 'awaiting_unblock' | 'awaiting_merge' | 'merging' | 'done' | 'failed' | 'cancelled';
  spec: (TaskSpecPart & { blockingQuestion?: string; subtasks: TaskSpecPart[]; askBeforeStart: boolean; askBeforeMerge: boolean; reason: string; responsibilities?: Responsibility[] }) | null;
  workItemIds: string[];
  /** reason and branch let the UI say it in its language; questions stored before 2026-10-19 have only text. */
  /** publish: automatic go-live is on, so the merge question offers Merge and publish, and Merge only. */
  question: { kind: 'start'; text: string; reason?: string | null; roadmap?: { expectedVersion: number; proposals: Array<{ id: string; path: string }> } } | { kind: 'merge'; text: string; branch?: string; publish?: boolean } | UnblockQuestion | null;
  settings: HubTaskSettings;
  error: string | null;
  /** error as a kind with its fields; tasks failed before 2026-10-19 have only error. */
  failure?: TaskFailure | null;
  dismissed: boolean;
  createdAt: string;
  updatedAt: string;
  /** Running, but its work waits for this unfinished work before it can start. */
  waitingOn?: { workItemId: string; title: string; state: string };
}

export interface CortexStatus {
  provider: 'claude-code' | 'codex' | 'antigravity' | null;
  label: string | null;
  candidates: Array<{ provider: string; label: string; state: 'ready' | 'unknown_auth' | 'held' | 'logged_out' | 'not_installed' | 'check_failed'; detail?: string; hold?: { kind: 'quota' | 'degraded'; until: string } }>;
}

export interface AgentPersona {
  liveVoice?: 'juniper' | 'cove';
  expertise?: string;
  toneOfVoice?: string;
  /** The principles and mental models the agent decides by (ContentTrail's thinking DNA). */
  thinkingDna?: string;
  primaryObjective?: string;
  successCriteria?: string;
  mustDo?: string;
  mustNotDo?: string;
}

/** The kinds of work an agent covers, which the runtime ranks leads and reviewers by: the server's ROLE_KINDS (workflow/templates.ts). */
export const ROLE_KINDS = ['planner', 'manager', 'architect', 'lead', 'product', 'analyst', 'specification', 'designer', 'frontend', // i18n-ignore: kind ids
  'developer', 'engineer', 'coder', 'writer', 'documentation', 'debugger', 'tester', 'researcher', 'reviewer', 'generalist'] as const; // i18n-ignore: kind ids
export type RoleKind = (typeof ROLE_KINDS)[number];

export interface ServerAgent extends ServerAgentRef {
  modelSelection?: ModelSelection | null;
  role: string;
  /** Its own kinds of work; null takes the shipped role's (older runtimes leave it out). */
  roleKinds?: RoleKind[] | null;
  /** The kinds it is ranked by: its own, else its shipped role's (older runtimes leave it out). */
  effectiveRoleKinds?: RoleKind[];
  persona: AgentPersona;
  preferredModel: string | null;
  fallbackModels: string[];
  /** The effort level it runs at on its models; null leaves it to the CLI (older runtimes leave it out). */
  preferredEffort?: string | null;
  /** The CLIs it continues on, in order, when its own is missing, signed out or out of quota (older runtimes leave it out). */
  fallbackEngines?: Engine[];
  active: boolean;
}

export interface ProjectAgent extends ServerAgent {
  /** True when the agent is active in this project (on by default until turned off in the project). */
  activeInProject: boolean;
}

/** One CLI an agent can run on: a model (a "latest" family such as `opus`, or a model id; null: the CLI decides) at an effort level. */
export interface Engine {
  provider: 'claude-code' | 'codex' | 'antigravity';
  model: string | null;
  effort: string | null;
}

/** One of an agent's prepared ideas on the hub start screen; the prompt is what a click sends as the person's message. */
export interface HubIdea {
  id: string;
  /** A boxicons class; the runtime only lets through the ones the hub knows. */
  icon: string;
  title: string; why: string; prompt: string;
  /** What it is for the product, and the existing feature an `extends_feature` idea adds to. */
  kind: 'new_feature' | 'extends_feature'; feature: string | null;
}

/** GET /api/projects/:projectId/hub/suggestions: four visible ideas with ready replacements, and preparation state. */
export interface HubSuggestionsInfo {
  status?: 'ready' | 'preparing' | 'failed' | 'unavailable' | 'empty';
  error?: 'auth' | 'quota_exhausted' | 'rate_limited' | 'not_installed' | 'licence' | 'generation_failed' | 'timeout' | 'invalid_output' | 'provider_unavailable' | 'repository_unavailable' | null;
  retryAt?: string | null;
  ideas: HubIdea[];
  /** Up to four prefetched replacements; optional for older runtimes. */
  reserve?: HubIdea[];
  preparing: boolean;
  emptyRepo: boolean;
  needsGoal: boolean;
}

export interface AgentInput {
  modelSelection?: ModelSelection | null;
  name: string;
  role: string;
  roleKinds?: RoleKind[] | null;
  provider: 'claude-code' | 'codex' | 'antigravity';
  persona?: AgentPersona;
  avatarUrl?: string | null;
  preferredModel?: string | null;
  fallbackModels?: string[];
  /** One of the preferred model's effort levels; null: the CLI's default. */
  preferredEffort?: string | null;
  /** Left out, the runtime gives a new agent the other CLIs' default engines; an empty list stays empty. */
  fallbackEngines?: Engine[];
  active?: boolean;
}

export interface TimelineEntry {
  at: string;
  kind: 'comment' | 'change_request' | 'stop' | 'lead' | 'review' | 'milestone' | 'image' | 'golive';
  author: string;
  agentId?: string;
  title: string;
  /** An image's body is its picture as markdown, ![name](attachment:ID). */
  body: string;
  /** What an agent asked for to make an image. */
  prompt?: string;
  /** A run.blocked milestone's reason as a code with its fields (body is its English). */
  block?: BlockDetail;
  /** A go-live entry's one place to go next: the published address, or the Publish page. */
  link?: { kind: 'publish' } | { kind: 'url'; url: string };
}

export interface WorktreeStatus {
  worktree: { id: string; branch: string; path: string; baseSha: string; status: string };
  exists: boolean;
  head: string | null;
  changes: Array<{ status: string; path: string }>;
  ahead: number;
  behindDefault: number;
  unmerged: number;
}

export interface CommitInfo {
  sha: string;
  author: string;
  date: string;
  subject: string;
  actor: string | null;
  files: number;
  insertions: number;
  deletions: number;
}

export interface IntegrationResult {
  id: string;
  state: 'completed' | 'conflict' | 'tests_failed' | 'checkout_dirty' | 'nothing_to_integrate';
  targetBranch: string;
  mergeSha: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface DashboardData {
  projects: Array<{ id: string; name: string; runningCount: number; blockedCount: number; waitingApprovalCount: number; doneCount: number; total: number; pendingApprovals: number }>;
  agents: Array<ServerAgentRef & { role: string; active: boolean; preferredModel: string | null; working: { workItemId: string; title: string | null; projectId: string; projectName: string | null; phase: string; role: string; since: string } | null }>;
  approvals: Array<{ id: string; projectId: string; projectName: string; workItemId: string; title: string | null; phase: string; createdAt: string }>;
  quota: Array<{ provider: string; window: string; usedPercent?: number; resetsAt?: string; status?: string; source: string; observedAt: string }>;
  providers?: ProviderStatus[];
  usage?: UsageRow[];
  recent: Array<{ id: number; type: string; projectName: string | null; workItemTitle: string | null; actor: string; createdAt: string }>;
}

/** One project's repository for its Dashboard card (server codeStats.ts). */
export interface CodeStats {
  projectId: string;
  name: string;
  /** null when the folder is not a git repository or nothing is committed in it. */
  repo: {
    files: number;
    lines: number | null;
    /** Largest first; color is GitHub's colour for the language. */
    languages: Array<{ name: string; color: string; bytes: number }>;
    stack: string[];
    commits: number;
    aiCommits: number;
    people: number;
    branches: number;
    firstCommitAt: string | null;
    lastCommitAt: string | null;
    /** Commits per day (YYYY-MM-DD) over the last 26 weeks; days without one left out. */
    activity: Record<string, number>;
  } | null;
}

export interface FolderListing {
  path: string;
  /** The folder above; null at the top: `/`, or on Windows a drive root or a network share. */
  parent: string | null;
  /** Windows only, and only when `parent` is null: the drives that exist (`C:\`, `D:\`…). Empty elsewhere. */
  drives: string[];
  home: string;
  repository: boolean;
  registered: boolean;
  blocked: string | null;
  /** Nothing in it at all, hidden files included. */
  empty: boolean;
  entries: Array<{ name: string; path: string; repository: boolean; registered: boolean; blocked: string | null }>;
  truncated: boolean;
}

export interface ProviderStatus {
  provider: string;
  held: { until: string; reason: string } | null;
  /** Paused by hand until a person resumes it (older runtimes leave it out). */
  paused?: boolean;
  /** False when the person has no subscription for it: the header's quota strip leaves it out (older runtimes leave it out). */
  subscribed?: boolean;
  degraded: { until: string; failures: number; lastError: string } | null;
  softLimited: boolean;
  running: number;
  waiting: number;
  limit: number;
  /** Installed and not known to be signed out ('ok'), or what keeps it from running; null before the first check (older runtimes leave it out). */
  cli?: 'ok' | 'not_installed' | 'not_signed_in' | 'check_failed' | null;
  /** Frugal mode: the CLI's small plan or its fast-burning quota keeps the strong model for big planning (older runtimes leave it out). */
  frugal?: { reason: 'small_plan' | 'fast_burn'; plan: string | null } | null;
}

/** One model version and the effort levels it takes (providers ModelOption). */
export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  /** The level a run uses when none is picked; null when the CLI decides. */
  defaultEffort: string | null;
}

export interface ProviderModels {
  provider: AgentInput['provider'];
  models: string[];
  options?: ModelOption[];
  /** The "latest" families to pick instead of a version: `opus`, `astra`, `argon` (older runtimes leave it out). */
  families?: string[];
  /** `live`: read from the CLI. `fallback`: the runtime's known list, because of `reason`. */
  source: 'live' | 'fallback';
  command?: string;
  reason?: string;
  checkedAt: string;
}

/** What a probe found about a CLI (the runtime's ProviderHealth, as far as the UI reads it). */
export interface ProviderHealth {
  provider: AgentInput['provider'];
  installed: boolean;
  auth: { state: 'logged_in' | 'logged_out' | 'unknown' | 'error' };
  /** Why a check failed (timed out, exit code), never the CLI's output. */
  error?: string;
  /** What a failed check printed, redacted and cut: for a problem report, not for a page to show. */
  errorDetail?: string;
}

export interface UsageRow {
  provider: string;
  day: string;
  runs: number;
  succeeded: number;
  failed: number;
  reported: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface RuntimeSettings {
  'quota.holdPercent': number;
  'quota.softPercent': number;
  'providers.maxConcurrent': number;
  'backups.intervalHours': number;
  'backups.keep': number;
  'load.cpuPercent': number;
  'load.ramPercent': number;
  'load.maxAgentsWhenBusy': number;
  /** Screenshots of the running app after the tests and before a person decides (older runtimes leave it out). */
  'previews.enabled'?: boolean;
  /** Notices of an agent that waits for a quota go to the macOS Notification Center too (older runtimes leave it out). */
  'notices.mac'?: boolean;
  /** Ideas for the Agent Hub start screen prepared in the background (older runtimes leave it out). */
  'hub.suggestions'?: boolean;
  /** Each run's structural numbers go to orqestria.com when it ends; off by default (older runtimes leave it out). */
  'commits.linkAuthor'?: boolean; 'learning.share'?: boolean;
  /** The desktop app sends Orqestria's own errors to its developers; off by default (older runtimes leave it out). */
  'errors.report'?: boolean;
  /** Orqestria updates the agent CLIs and checks each new version; on by default (older runtimes leave it out). */
  'cli.autoUpdate'?: boolean;
  /** The person has a subscription for the CLI; on by default (older runtimes leave them out). */
  'subscription.claude-code'?: boolean;
  'subscription.codex'?: boolean;
  'subscription.antigravity'?: boolean;
}

export interface LoadSample {
  at: string;
  cpu: number;
  ram: number;
}

/** GET /api/system/load: CPU and memory of this machine and the agents it holds back while busy. */
export interface SystemLoad {
  current: { cpuPercent: number; ramPercent: number; ramUsedBytes: number; ramTotalBytes: number; at: string } | null;
  average: { cpuPercent: number; ramPercent: number } | null;
  busy: Array<'cpu' | 'ram'>;
  thresholds: { cpuPercent: number; ramPercent: number; maxAgentsWhenBusy: number };
  cores: number;
  intervalSeconds: number;
  windowSeconds: number;
  history: LoadSample[];
  agents: { running: number; waiting: number; maxWhenBusy: number; limited: boolean };
}

/** GET /api/search (server search.ts): at most five of each kind, best matches first. */
export interface SearchResults {
  query: string;
  workItems: Array<SearchHit & { type: string; state: string; priority: string }>;
  conversations: Array<SearchHit & { agent: { id: string; name: string; avatarUrl: string | null } | null; updatedAt: string; running: boolean }>;
  documents: Array<SearchHit & { docType: string; status: string }>;
  skills: Array<SearchHit & { description: string; origin: string; usable: boolean }>;
  agents: Array<SearchHit & { role: string; avatarUrl: string | null; active: boolean }>;
}

export interface SearchHit {
  id: string;
  title: string;
  /** Where the long text matched, when the title did not. */
  snippet: string | null;
}

export interface WindowsArchArtifact {
  installer: string;
  sha256: string;
  runtimeSha256: string;
  rootfsSha256: string;
}

/** The newest release on orqestria.com (packages/server/src/updates.ts). */
export interface LatestRelease {
  version: string;
  commit: string;
  date: string;
  notes: { en: string; hu: string; de: string };
  download: string;
  sourceUrl?: string;
  mac?: { dmg: string };
  windows?: {
    x64?: WindowsArchArtifact;
    arm64?: WindowsArchArtifact;
  };
  /** The Linux AppImage per processor, with its SHA-256 (no code signature on Linux). */
  linux?: {
    x64?: { appImage: string; sha256: string };
    arm64?: { appImage: string; sha256: string };
  };
  /** False when it came out without notes: nothing to link then. */
  described?: boolean;
}

/** What the automatic update of an agent CLI last did; null: nothing yet. */
export type CliUpdateOutcome = 'current' | 'updated' | 'rolled_back' | 'bad_version' | 'postponed' | 'not_managed' | 'not_updated' | 'went_forward' | 'broken_elsewhere';

/**
 * GET /api/cli-updates: enabled: the person's switch (cli.autoUpdate); mayUpdate: this runtime is the installed app,
 * the only one that changes the machine's CLIs. Each CLI's detail is machine text, not for people.
 */
export interface CliUpdatesState {
  enabled: boolean;
  mayUpdate: boolean;
  clis: Array<{ provider: ProviderId; version: string | null; outcome: CliUpdateOutcome | null; at: string | null; detail: string[] }>;
}

export interface UpdateState {
  current: string;
  currentLabel: string;
  /** False in a source checkout, which does not look. */
  enabled: boolean;
  checkedAt: string | null;
  failed: boolean;
  latest: LatestRelease | null;
  available: boolean;
  /** False when the newer version came out after the licence's updates ended (an older runtime leaves it out). */
  covered?: boolean;
  renewUrl?: string | null;
}

/** The licence key's state, as the runtime holds it (packages/server/src/licence/service.ts). */
export interface LicenceState {
  /** `not_covered`: this build came out after a perpetual licence's updates ended; `other_device`: the licence belongs to another Mac. */
  status: 'not_required' | 'missing' | 'valid' | 'ending' | 'ended' | 'withdrawn' | 'not_covered' | 'other_device';
  required: boolean;
  /** As people see it: `ORQ-7K2M-9QXP`. */
  serial: string | null;
  name: string | null;
  channel: string | null;
  /** When a trial, annual licence or key from before codes ends. */
  endsAt: string | null;
  plan?: 'perpetual' | 'trial' | 'annual' | 'lifetime' | 'remote' | 'team' | null;
  /** When a perpetual licence's updates end. */
  supportUntil?: string | null;
  /** The activation code's last four characters. */
  code4?: string | null;
  /** While `not_covered`: the newest release the licence covers. */
  lastCovered?: { version: string; download: string } | null;
}

/** What the window offers below the code boxes (the account server's offer, kept by the runtime). */
export interface LicenceOffer {
  prices: Array<{ currency: 'HUF' | 'EUR'; licence: number; renewal: number; net: boolean }>;
  buyUrl: string;
  renewUrl: string;
  terms: { url: string; version: string };
  privacy: { url: string; version: string };
  support: string;
}

export interface SystemInfo {
  version: string;
  /** As people see it: `0.5.558 (6f87d25)`. */
  versionLabel: string;
  commit: string | null;
  node: string;
  platform: string;
  uptimeSeconds: number;
  home: string;
  dbBytes: number;
  integrity: { checkedAt: string; result: string };
  backups: Array<{ file: string; bytes: number; createdAt: string }>;
  backend: string;
  providers: ProviderStatus[];
  settings: RuntimeSettings;
  /** The runtime's own system (inside WSL on Windows) and each CLI's version; older runtimes leave it out. */
  host?: { os: string; clis: Record<string, string | null> };
}

export type AllocationMode = 'auto' | 'preferred' | 'manual';

export interface DynamicSettings {
  ownRules: string; maxRoundsPerQuestion: number; consultsByWeight: { light:number; normal:number; heavy:number }; reserveShare:number;
}
export type DynamicSettingsPatch = Partial<Omit<DynamicSettings,'consultsByWeight'>> & {consultsByWeight?:Partial<DynamicSettings['consultsByWeight']>};
export interface DynamicWorkflowState {
  settings:DynamicSettings; revision:number;
  bounds:{ownRules:{maxLength:number};maxRoundsPerQuestion:{min:number;max:number};consultsByWeight:{min:number;max:number};reserveShare:{min:number;max:number}};
  activeContracts:Array<{rootItemId:string;revision:number;maxExecutions:number;maxConsults:number}>;
}
export type DynamicWorkflowResult = DynamicWorkflowState & {effectiveFor:'future_tasks'};
export interface DynamicContract {settings:DynamicSettings;revision:number;rootItemId:string;maxExecutions:number;maxConsults:number;coordinatorAgentId:string|null;coordinatorRevision:number|null;plannedItemIds:string[];reserveLimit:number}
export type AcceptanceChecks = Array<Array<{kind:Evidence['kind'];role?:string;confirm?:string}>|null>;
export type DynamicConsultContextLevel = 'question' | 'goals' | 'run';
export interface DynamicConsult {
  id: string; expertAgentId: string; agent: string; role: 'draft' | 'spec' | 'opinion' | 'unblock';
  question: string; questionId: string; round: number; durationMs: number;
  outcome: 'running' | 'answered' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted' | 'deferred';
  answer?: string | null;
  error?: string;
  /** Requested level. Older consultations have no recorded context metadata. */
  contextLevel?: DynamicConsultContextLevel;
  /** Exact context prepared before dispatch; outcome separately records execution success. */
  contextSnapshot?: {
    level: DynamicConsultContextLevel;
    prompt: string;
    sourceRefs: string[];
    truncated: boolean;
    repository: 'none' | 'read_only';
    contentHash: string;
    historyPath?: string;
    historyHash?: string;
  };
}

export interface WorkItemDetail {
  chatConversationId?: string | null;
  scheduledTaskId?: string | null;
  dueAt?: string | null;
  id: string;
  projectId: string;
  parentId: string | null;
  type: ServerCard['type'];
  title: string;
  description: string;
  acceptance: string[];
  acceptanceChecks?: AcceptanceChecks | null;
  dynamicContract?: DynamicContract | null;

  priority: ServerCard['priority'];
  state: string;
  template: string | null;
  /** The preferred lead ("preferred") or the fixed lead ("manual"). */
  preferredLeadAgentId: string | null;
  allocationMode: AllocationMode;
  manualReviewerIds: string[];
  approvalPhases: string[];
  /** Skills the lead and the reviewers always get, on top of the skill rules (older runtimes leave both out). */
  pinnedSkillIds?: string[];
  /** Approved Knowledge Base documents the lead and the reviewers always read. */
  pinnedDocumentIds?: string[];
  source: 'user' | 'agent' | 'sentry' | 'errors' | 'security' | 'chat';
  /** How its runs go (the runtime's RunPolicy); the weight part is what the card shows. */
  runPolicy?: { weight?: Weight; weightReason?: string; weightRaise?: { by: WeightRaise; detail: string } };
  /** What proves each acceptance criterion (the runtime's workflow/evidence.ts); older runtimes leave it out. */
  evidence?: Evidence[];
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
}

/** One proof of an acceptance criterion: a passing test run, a preview shot, a reviewer's verification or the person's own check. */
export interface Evidence {
  invalidatedByAttempt?: string;
  kind: 'test' | 'preview' | 'review' | 'person';
  /** 0-based index into the item's acceptance; null proves every criterion. */
  criterion: number | null;
  ref: string;
  /** The run it came from; null for the person's own check. */
  runId: string | null;
  by: string; /** The expert checks this review carried out, where its criterion names several. */ roles?: string[];
  at: string;
}

export interface ArchivedWorkItem extends WorkItemDetail {
  archivedAt: string;
  /** Title of the parent, also when the parent is still on the board. */
  parentTitle: string | null;
}

export interface WorkItemPatch {
  title?: string;
  description?: string;
  acceptance?: string[];
  priority?: ServerCard['priority'];
  /** Another workflow, before the work starts (Backlog or Ready); it brings its own gates unless `approvalPhases` comes with it. */
  template?: string;
  approvalPhases?: string[];
  allocation?: { mode: AllocationMode; leadAgentId?: string | null; reviewerAgentIds?: string[] };
  pinnedSkillIds?: string[];
  pinnedDocumentIds?: string[];
  /** The weight with the person's reason; it ends a raise the runtime made. */
  weight?: { weight: Weight; reason?: string };
  expectedVersion?: number;
}

/** One step of a workflow (the runtime's StepSettings). Anything left out is the step type's default. */
export interface WorkflowStep {
  type: string;
  lead?: string | null;
  reviewerIds?: string[];
  reviewerCount?: number;
  /** One per reviewer seat, in seat order; a missing entry is verify. Read-only in the step editor; set through the API, the MCP tool or the chat. */
  reviewerModes?: Mode[];
  level?: 'default' | 'light' | 'balanced' | 'strong';
  model?: string | null;
  instructions?: string;
  tdd?: boolean;
  skillIds?: string[];
  reads?: string[];
  /** An approval gate after the step. */
  gate?: boolean;
  revisionRounds?: number | null;
  boardState?: 'running' | 'validating';
  goal?: string;
  deliverable?: string;
  rubric?: string[];
  tests?: { scope?: 'all' | 'affected'; onFail?: string; fixAttempts?: number | null };
  /** Knowledge review only (steps.ts ReviewSettings). */
  review?: { handOn?: boolean; flagOutdated?: boolean; onContradiction?: 'ask' | 'note' };
  /** Knowledge update only (steps.ts UpdateSettings). */
  update?: { rewrite?: boolean; revalidate?: boolean; propose?: boolean };
}

/** What a person saves of a workflow. */
export interface WorkflowInput {
  name: string;
  /** When to use this workflow (shown on Start and included in agent prompts so agents pick the right workflow). */
  description?: string;
  /** The work types that start this workflow when nothing else is chosen. */
  defaultFor: string[];
  steps: WorkflowStep[];
  /** Settings of the steps the runtime inserts itself (merge_resolution, preview). */
  automatic?: Record<string, WorkflowStep>;
  layout?: Record<string, { x: number; y: number }>;
  budget?: number | null;
}

export interface ServerWorkflow extends WorkflowInput {
  id: string;
  /** `task`, `small`, `bug`, `spike`, `epic` for the built-ins, `wf_…` for the others. */
  key: string;
  builtIn: boolean;
  version: number;
  archivedAt: string | null;
}

export interface WorkflowProblem {
  code: string;
  stepType?: string;
  message: string;
}

export interface WorkflowCheck {
  problems: WorkflowProblem[];
  warnings: WorkflowProblem[];
}

/** The model each level means on each provider. */
export type ModelLevels = Record<'claude-code' | 'codex' | 'antigravity', Record<'light' | 'balanced' | 'strong', string>>;

/** Null on older agents preserves their configured model and fallback behavior. */
export type ModelSelection = 'auto' | 'light' | 'balanced' | 'strong' | 'manual';
export interface ModelSelectionDecision {
  requestedModel?: string | null;
  catalogSource?: 'live' | 'documented_alias';
  tier: 'light' | 'balanced' | 'strong' | null;
  reason: 'simple_task' | 'development_task' | 'critical_task' | 'complex_context' | 'verified_failure' | 'replanning' | 'manual_tier' | 'manual_model' | 'workflow_choice' | 'work_item_choice' | 'project_lead_choice' | 'frugal_plan';
  source: 'auto' | 'agent' | 'workflow' | 'work_item' | 'project_lead';
  leadAllocation?: LeadAllocation & { phase: string; actualWorkVersion: number; requestedEffort: string | null; dispatchedEffort: string | null };
  model: string | null;
  provider: AgentInput['provider'];
  escalated: boolean;
}

/** Some levels of some providers: `{ 'claude-code': { strong: 'sonnet' } }`. */
export type ModelLevelsPatch = { [P in keyof ModelLevels]?: Partial<ModelLevels[P]> };

export interface LeadAllocationResult {
  decisionId: string; taskId: string; phase: string;
  outcome: 'selected' | 'not_eligible' | 'stale_mandate_or_work' | 'verified_quality_escalation' | 'provider_not_in_engine_chain' | 'provider_fallback' | 'candidate_rejected';
  requested: LeadModelChoice; dispatched: { provider: string; model: string | null; effort: string | null } | null;
  reportedModel: string | null; workVersion: number;
}
export interface RunDetail {
  recoveryActivity?: {
    state: 'diagnosing' | 'consulting' | 'planning' | 'waiting' | 'needs_input' | 'stopped';
    agent?: string;
    condition?: 'dependency' | 'provider' | 'licence' | 'capacity';
    subject?: string;
    /** The awaited task and its state, for a dependency wait. */
    subjectId?: string;
    subjectState?: string;
    until?: string | null;
  };
  dynamicContract?: DynamicContract | null;
  id: string;
  state: string;
  template: string;
  phases: string[];
  currentPhaseIndex: number;
  blockedReason: string | null;
  /** blockedReason as a code with its fields; null or missing for other reasons and older runs. */
  blockedDetail?: BlockDetail | null;
  unblockQuestion?: UnblockQuestion | null;
  /** The lead's name while it decides how this blocked run goes on; the person need not act then. */
  leadDeciding?: string | null;
  /** While leadDeciding: the lead's turn is parked on quota, back at `until` (null when no CLI said). The person may go on now. */
  leadWaiting?: { until: string | null } | null;
  /** What the latest reviewed attempt did for the work (the runtime's RunProgress); missing on older runtimes, null before any review. */
  progress?: { attempt: number; stall: number; openFindings: number; artifactChanged: boolean } | null;
  executionCount: number;
  /** What the run's agents reported doing while it works, newest last; only on an active run. */
  liveSteps?: Array<{ agentId: string; agentName: string; role: string; phase: string; text: string; at: string }>;
  /** The run's agent-run allowance; missing on older runtimes. */
  budget?: { maxExecutions: number };
  attempts: Array<{
    id: string;
    phase: string;
    attempt: number;
    state: string;
    outcome: string | null;
    /** Latest exact host test receipt; not inferred from outcome prose or run completion. */
    checkResult?: { result: string; retrying: boolean };
    leadAgentId: string | null;
    reviewerAgentIds?: string[];
    createdAt?: string;
    selection?: {
      dynamicConsults?: DynamicConsult[];
      modelSelections?: Record<string, ModelSelectionDecision>;
      leadAllocationResults?: Record<string, LeadAllocationResult>;
      allocation?: AllocationMode;
      lead?: { agentId: string; reason: string };
      /** The seats; `mode` when the step or the weight chose one (a missing mode verifies). */
      reviewers?: Array<{ agentId: string; provider: string; reason: string; mode?: Mode }>;
      skills?: Record<string, { selected: Array<{ skillId?: string; name: string; mode: string; reason: string }>; skipped: Array<{ skillId?: string; name: string; reason: string }> }>;
      /** What a Knowledge review found (workflow/knowledgeSteps.ts ReviewResult). */
      knowledgeReview?: {
        relevant: Array<{ documentId: string; key: string; title: string; why: string }>;
        contradictions: Array<{ documentId: string; key: string; title: string; document: string; workItem: string }>;
        outdated: Array<{ documentId: string; key: string; title: string; why: string }>;
      };
    };
    knowledgeReads?: Array<{documentId?:string;documentVersion?:number;decisionId?:string;decisionVersion?:number;version?:number;sectionId?:string;agentId?:string;role?:string;offset?:number;deliveredChars?:number}>;
    contextRefs?: Array<{ complete?:boolean; omittedSectionIds?:string[]; documentId: string; canonicalKey: string; docType?: string; version: number; reason?: string }>;
    reviews: Array<{ reviewerAgentId: string; provider: string; verdict: string; summary: string; findings: Array<{ severity: string; location: string; evidence: string }>; missingSkills?: string[] }>;
  }>;
}

export interface KnowledgeReliability {
  purpose: 'reference' | 'decision_record' | 'observation' | 'development_log' | 'unclassified';
  freshness: 'current' | 'needs_review' | 'unknown'; owner?: 'knowledge' | 'repository';
  sources: Array<{kind:'repository';commit:string;path?:string;blob?:string} | {kind:'document';documentId:string;version:number} | {kind:'external';url:string}>;
  verifiedAt: string | null; verifiedBy: string | null;
}
export interface KnowledgeDocument {
  reliability?: KnowledgeReliability;
  id: string;
  projectId: string;
  canonicalKey: string;
  docType: string;
  title: string;
  status: 'draft' | 'approved' | 'superseded';
  currentVersion: number;
  humanProtected: boolean;
  workItemId: string | null;
  createdAt: string;
  updatedAt: string;
  pendingProposals?: number;
  staleWorkItems?: number;
  /** Open "looks outdated" flags on the document. */
  outdatedFlags?: number;
}

/** A document that looks out of date, as a Knowledge review or update judged it (knowledge.ts OutdatedFlag). */
export interface OutdatedFlag {
  id: string;
  documentId: string;
  canonicalKey: string;
  title: string;
  version: number;
  reason: string;
  workItemId: string | null;
  workItemTitle: string | null;
  runId: string | null;
  step: 'knowledge_review' | 'knowledge_update' | null;
  state: 'open' | 'closed';
  closedReason: 'revised' | 'revalidated' | 'dismissed' | null;
  flaggedAt: string;
  closedAt: string | null;
  closedBy: string | null;
}

/** A change a work item's Knowledge update left for a person to accept or reject. */
export interface DocumentChangeProposal {
  id: string;
  documentId: string;
  documentTitle: string;
  canonicalKey: string;
  createdAt: string;
}

export interface KnowledgeRevision {
  id: string;
  version: number;
  content: string;
  contentHash: string;
  provenance: Record<string, unknown>;
  createdAt: string;
  /**
   * What the provenance points at, resolved in the document's project (the server's
   * `revisionsWithLinks`): the task it was written for, that task's chat and the lead agent. Sent
   * with a document's revisions; a server older than the field sends none.
   */
  links?: {
    workItem: { id: string; title: string } | null;
    chat: { conversationId: string; title: string } | null;
    leadAgent: { id: string; name: string; avatarUrl: string | null; provider: string } | null;
  };
}

export interface KnowledgeProposal {
  id: string;
  baseVersion: number;
  content: string;
  provenance: Record<string, unknown>;
  state: 'pending' | 'accepted' | 'rejected';
  decidedBy: string | null;
  createdAt: string;
}

export interface KnowledgeDecision {
  id: string; documentId: string; documentVersion: number; questionId: string; workItemId: string | null;
  choice: string; why: string; authority: 'person' | 'agent'; lifecycle: 'proposed' | 'current' | 'superseded' | 'withdrawn';
  currentLifecycle: KnowledgeDecision['lifecycle']; version: number;
  successors: Array<{ id: string; documentId: string; documentVersion: number; choice: string }>;
}

export interface KnowledgeDocumentDetail {
  decisions?: KnowledgeDecision[];
  reliability?: KnowledgeReliability;
  document: KnowledgeDocument;
  attachments?: Attachment[];
  revisions: KnowledgeRevision[];
  proposals: KnowledgeProposal[];
  /** Its open outdated flags (newest first). */
  outdated?: OutdatedFlag[];
}

export interface KnowledgeHit {
  document: KnowledgeDocument;
  score: number;
  snippet: string;
}

export interface KnowledgeDiff {
  added: number;
  removed: number;
  truncated: boolean;
  hunks: Array<{ oldStart: number; newStart: number; lines: Array<{ op: ' ' | '+' | '-'; text: string }> }>;
}

/** The project's knowledge map (server knowledgeGraph.ts); layout and colors are the UI's. */
export interface KnowledgeGraph {
  projectId: string;
  documents: number;
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
}

export interface KnowledgeGraphNode {
  id: string;
  kind: 'project' | 'doc_type' | 'document' | 'topic' | 'work_item' | 'source' | 'decision';
  label: string;
  /** Visual weight: project 32, types 16, documents 8–14, topics and work items 4–8. */
  size: number;
  /** The document or work item the node opens. */
  ref?: string;
  docType?: string;
  meta: Record<string, string | number | boolean | null>;
}

export interface KnowledgeGraphEdge {
  from: string;
  to: string;
  relation: 'has_type' | 'contains' | 'mentions' | 'written_for' | 'read_by' | 'pinned_by' | 'built_on' | 'parent' | 'source_of' | 'supersedes';
  strength: number;
  stale?: boolean;
}

export interface ConsistencyIssue {
  kind: string;
  severity: 'warning' | 'info';
  message: string;
  documentId?: string;
  workItemId?: string;
}

export interface ConsistencyReport {
  checkedAt: string;
  documents: number;
  issues: ConsistencyIssue[];
}

export interface StaleFlag {
  id: string;
  workItemId: string;
  documentId: string;
  title: string;
  usedVersion: number;
  currentVersion: number;
  state: 'stale' | 'revalidated';
  resolvedBy: string | null;
}

export interface SkillAssignment {
  id: string;
  skillId: string;
  agentId: string | null;
  phase: string | null;
  projectId: string | null;
  mode: 'mandatory' | 'dynamic' | 'disabled';
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  source: 'discovered' | 'manual' | 'agent';
  origin: string;
  originPath: string | null;
  projectId: string | null;
  version: string | null;
  contentHash: string;
  executable: string[];
  trust: 'untrusted' | 'trusted' | 'blocked';
  status: 'available' | 'missing';
  usable: boolean;
  /** 'assigned': only the agents with an agent-level rule may use it. */
  agentScope?: 'all' | 'assigned';
  reviewedBy: string | null;
  reviewedAt: string | null;
  updatedAt: string;
  duplicates?: string[];
  assignments?: SkillAssignment[];
  /** Listed for a project: whether the skill is on there. */
  activeInProject?: boolean;
}

/** Why a skill is in a project, and whether it is on there. */
export interface SkillActivation {
  /** default: shipped and on in every project; repository: from the project's own skill folders. */
  kind: 'default' | 'repository' | 'template' | 'added';
  templateId: string | null;
  on: boolean;
}

export interface ProjectSkill extends SkillInfo {
  activation: SkillActivation;
}

/** A kind of project (Laravel, mobile app …) and the shipped skills it brings. */
export interface ProjectSkillTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  /**
   * url: a linked skill (GitHub), fetched and trusted when installed; skillId is null until then.
   * detected: null for a skill every project of the kind needs; for a stack-dependent one (Filament,
   * Supabase …) what shows the repository uses it, empty when it does not.
   */
  skills: Array<{ name: string; skillId: string | null; description: string; on: boolean; usable: boolean; url: string | null; source: string | null; license: string | null; detected?: string[] | null }>;
  /** What makes the repository look like this kind of project ("artisan", "expo in package.json" …); empty when nothing does. */
  detected: string[];
}

export interface ProjectSkills {
  skills: ProjectSkill[];
  templates: ProjectSkillTemplate[];
}

export interface SkillSources {
  sources: Array<{ origin: string; dir: string; projectId: string | null }>;
  configuredPaths: string[];
  nativeSkillControl: Record<string, { off: boolean; how: string }>;
}

export interface DiscoveryReport {
  sources: Array<{ origin: string; dir: string; exists: boolean; found: number }>;
  added: number;
  changed: number;
  unchanged: number;
  missing: number;
  trustRevoked: number;
}

export interface SentryIntegration {
  projectId: string;
  baseUrl: string;
  organization: string;
  project: string;
  mode: 'monitor' | 'auto_investigate' | 'auto_fix';
  environments: string[];
  minLevel: string;
  dailyRunLimit: number | null;
  enabled: boolean;
  hasWebhookSecret: boolean;
  hasApiToken: boolean;
  webhookPath: string;
  lastReconciledAt: string | null;
}

export interface SentryChoice {
  slug: string;
  name: string;
}

/** One level of what a Sentry API token can see; the server fills the part that was asked for. */
export interface SentryOptions {
  organizations?: SentryChoice[];
  projects?: SentryChoice[];
  suggestedProject?: string | null;
  environments?: string[];
}

export type ProviderId = 'claude-code' | 'codex' | 'antigravity';

/** What the CLI reported for a server (packages/server/src/mcp.ts); Claude Code checks it, Codex and Antigravity only say on or off. */
export type McpStatus = 'connected' | 'needs_sign_in' | 'failed' | 'not_configured' | 'on' | 'on_signed_in' | 'off' | 'unknown';

export interface McpServerRow {
  /** The name exactly as the CLI prints it. */
  name: string;
  kind: 'connector' | 'plugin' | 'own';
  transport: 'stdio' | 'http' | null;
  /** The host only, for http servers. */
  host: string | null;
  status: McpStatus;
  /** Codex: the server signs in with OAuth. */
  oauth?: true;
  /** Where the server is available to a run in this project; null when the server is off (Codex, Antigravity). */
  inProject: 'all' | 'this' | 'off' | null;
  /** Claude Code's own servers. */
  scope?: 'user' | 'local' | 'project';
  /** Antigravity: the tools granted (`'all'` or their names), null when none. */
  grant?: 'all' | string[] | null;
  /** Codex: no run can switch the server off (its name, or the id of the plugin that brings it, cannot be named in an override). */
  cannotDisable?: true;
  /** Codex: the plugins (`<plugin>@<marketplace>`) that bring the server; a run switches it off with them. */
  plugins?: string[];
}

export interface McpSnapshot {
  provider: ProviderId;
  /** `not_installed` and `not_signed_in`: the CLI was not asked, so the list is what was known before. */
  cli: 'ok' | 'not_installed' | 'not_signed_in' | 'check_failed';
  /** The last attempt to list; null when this CLI was never listed for the project. */
  checkedAt: string | null;
  servers: McpServerRow[];
  /** What went wrong in the last attempt; the servers are then the last good list, or a part of it. */
  error: string | null;
}

export interface McpAssignment {
  id: string;
  projectId: string;
  provider: ProviderId;
  serverName: string;
  agentId: string;
  /** What the agent may do with the server. */
  instruction: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface McpAssignInput {
  provider: ProviderId;
  serverName: string;
  agentId: string;
  instruction: string;
}

/** What a filled secret value is sent as for a preview (R25): non-empty, so the row stays, and what the preview masks with. */
export const MCP_SECRET_PLACEHOLDER = '••••';

const mcpToolsPath = (projectId: string, provider: ProviderId, server: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/mcp/${encodeURIComponent(provider)}/${encodeURIComponent(server)}/tools`;

export interface CloudflareView { projectId: string; enabled: boolean }
export type McpPresetId = 'unity' | 'unity-coplay' | 'blender' | 'figma' | 'sentry' | 'github' | 'supabase' | 'cloudflare';
export type UnitySetupStatus = 'not_unity' | 'unsupported' | 'unreadable' | 'cli_missing' | 'pipeline_missing' | 'available';
export interface McpPreset {
  id: McpPresetId; name: string; docsUrl: string; providers: ProviderId[]; spec: McpServerSpec | null;
}
export interface McpPresetView {
  projectPath: string;
  unity: { version: string | null; pipeline: boolean | null; cli: boolean; status: UnitySetupStatus };
  presets: McpPreset[];
}
export interface UnityEditorCheck { status: 'editor_detected' | 'not_running' | 'unavailable' | 'failed' }

/** An MCP server to install, as the add form describes it (packages/providers/src/mcpInstall.ts). */
export interface McpServerSpec {
  name: string;
  description?: string;
  /** `remote`: an http server at `url`. `local`: a process the CLI starts (`command` and `args`). */
  kind: 'remote' | 'local';
  url?: string;
  /** Remote only. The values are secrets; a row left empty is not passed on. */
  headers?: Array<{ name: string; value: string }>;
  /** Local only: one executable word. */
  command?: string;
  args?: Array<{ value: string; secret?: boolean }>;
  /** Local only. The values are secrets; a row left empty is not passed on. */
  env?: Array<{ name: string; value: string }>;
  /** Claude Code only. Default `user`. */
  claudeScope?: 'user' | 'local';
}

/** What is wrong with a spec; the form words each next to its field. */
export type McpSpecProblem = 'name' | 'url' | 'command' | 'header_name' | 'env_name' | 'missing_url' | 'missing_command' | 'description_too_long' | 'control_chars';

/** One way to run a registry server: its remote, or a package started from a command. Every secret in `spec` is empty. */
export interface McpRegistryOption {
  kind: 'remote' | 'npm' | 'pypi' | 'oci';
  spec: McpServerSpec;
}

export interface McpRegistryHit {
  /** The registry's name, e.g. `io.github.upstash/context7`; the install keeps it as its registryId. */
  id: string;
  name: string;
  description: string;
  options: McpRegistryOption[];
}

export type McpRegistrySearch = { hits: McpRegistryHit[] } | { error: 'unreachable' };

/** Why a README could not fill the form; the form words each. */
export type McpReadmeFillError = 'not_github' | 'not_found' | 'too_large' | 'unreachable' | 'no_cli' | 'unreadable';
export type McpReadmeFill = { spec: McpServerSpec } | { error: McpReadmeFillError };

/** The install preview: the spec's problems, and per CLI its command with every secret masked (null when it would not run). */
export interface McpPreview {
  problems: McpSpecProblem[];
  commands: Array<{
    provider: ProviderId;
    command: string | null;
    /** `message` is display-ready: show it as it is. */
    support: { ok: true } | { ok: false; reason: 'codex_headers'; message: string };
  }>;
}

export type McpInstallSource = 'form' | 'registry' | 'readme';

export interface McpInstallInput {
  spec: McpServerSpec;
  /** Each CLI once, installed into in this order. */
  providers: ProviderId[];
  source: McpInstallSource;
  registryId?: string;
}

/** What one CLI came to. `reason` is display-ready text (on `removed` too, as a note): show it as it is. */
export interface McpInstallResult {
  provider: ProviderId;
  outcome: 'installed' | 'removed' | 'failed' | 'skipped';
  reason?: string;
}

/** A server Orqestria installed. Every project's Claude local-scope rows are listed: match `projectId` for this project's. */
export interface McpInstall {
  id: string;
  provider: ProviderId;
  name: string;
  /** Claude Code only; null for the other CLIs. */
  scope: 'user' | 'local' | null;
  /** Set only for Claude's local scope. */
  projectId: string | null;
  description: string | null;
  source: McpInstallSource;
  registryId: string | null;
  installedBy: string;
  installedAt: string;
}

export interface McpListedTool {
  name: string;
  /** One line; '' when the server gave none. */
  description: string;
  /** The server's read-only hint; null when it does not say (always null for a listing through Claude Code's sign-in). */
  readOnly: boolean | null;
}

export type McpToolMode = 'all' | 'read_only' | 'choose';

export interface McpToolPolicy {
  provider: ProviderId;
  serverName: string;
  /** The project for Claude's local-scope and `.mcp.json` servers; null for shared ones. */
  projectId: string | null;
  mode: McpToolMode;
  /** The chosen tools, in mode `choose`. */
  allowed: string[];
  tools: McpListedTool[];
  /** When the tools were last listed; null when never. */
  listedAt: string | null;
}

export interface McpToolPolicyView {
  /** null: no policy yet, which means All tools. */
  policy: McpToolPolicy | null;
  /** Orqestria installed this server with this CLI. */
  installed: boolean;
  /** Antigravity: one of the person's own grants allows more than the policy. */
  ownGrantWider: boolean;
}

/**
 * Why Load tools found nothing; the dialog words each. `not_approved`: a Claude Code `.mcp.json` server the person has
 * not approved for this repository in Claude Code (or turned off there), so it is not started. `switched_off`: a
 * server the person switched off in Codex or Antigravity, which is not started either.
 */
export type McpLoadToolsError = 'timeout' | 'auth' | 'failed' | 'not_supported' | 'not_approved' | 'switched_off';

/** The configured local development database; a prior test is not a live health claim. */
export interface DBHubView {
  projectId: string;
  enabled: boolean;
  configured: boolean;
  check: 'untested' | 'passed' | 'failed';
  checkedAt: string | null;
}
export interface DBHubInput { enabled?: boolean; dsn?: string | null; readOnlyUser?: boolean }

/**
 * The built-in Context7 (packages/server/src/context7.ts). `providers` count only while `enabled`. Antigravity takes no server per
 * run, so Orqestria sets it up there: `pending` before it did, `switched_off` when the person's own context7 is off in
 * Antigravity, `not_installed` when there is no `agy` on this machine (not a failure), `failed` with `error`, in the
 * language of the page, when the setup did not work.
 */
export interface Context7View {
  enabled: boolean;
  providers: Record<ProviderId, boolean>;
  hasApiKey: boolean;
  antigravity: { state: 'off' | 'pending' | 'ready' | 'switched_off' | 'not_installed' | 'failed'; error?: string };
}

/** A change of Context7's settings: only what changed. `apiKey` is write-only: a string sets or replaces the key, null removes it. */
export interface Context7Input {
  enabled?: boolean;
  providers?: Partial<Record<ProviderId, boolean>>;
  apiKey?: string | null;
}

/** Cortex on Telegram (packages/server/src/telegram.ts): one bot for every project; the token is write-only. */
export interface TelegramView {
  configured: boolean;
  enabled: boolean;
  bot: { username: string; name: string } | null;
  linked: { name: string; username: string | null } | null;
  /** The t.me link with the start code that links the person's chat; null once linked. */
  linkUrl: string | null;
  project: { id: string; name: string } | null;
  problem: 'token_rejected' | 'unreachable' | null;
  /** Cortex: the projects whose own bot tells their news instead. */
  ownBots?: Array<{ id: string; name: string }>;
  /** A project's bot: the lead it speaks as (null without one). */
  lead?: { id: string; name: string; avatarUrl: string | null } | null;
}

/** A change: a string sets or replaces the bot token, null removes the bot. photo: a project's bot only, a JPEG data URL. */
export interface TelegramInput { botToken?: string | null; enabled?: boolean; photo?: string }

export interface RemoteSessionInfo {
  sid: string;
  label: string;
  connectedAt: string;
}

export interface RemoteView {
  enabled: boolean;
  preventSleep: boolean;
  deviceName: string;
  state: 'disabled' | 'pending' | 'connecting' | 'online' | 'error' | 'store_unavailable';
  subjectId: string | null;
  publicKey: string | null;
  fingerprint: string | null;
  shareUrl: string | null;
  qrSvg: string | null;
  pairingCode: string | null;
  connectedClients: number;
  sessions: RemoteSessionInfo[];
  problem: string | null;
}

/** Phone access on the computer's own hostname (packages/server/src/remote/phone/access.ts). */
export interface TeamMember { id: string; name: string; projectIds: string[]; active: boolean }
export interface PhoneView {
  team?: boolean;
  historyProjects?: Array<{ id: string; name: string }>;
  enabled: boolean;
  state: 'off' | 'preparing' | 'ready' | 'error';
  hostname: string | null;
  tunnel: 'connecting' | 'connected' | 'retrying' | 'stopped' | null;
  error: string | null;
  origin: string | null;
  devices: Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>;
}

export interface PhonePairing { id: string; url: string; qrSvg: string; expiresAt: string }

export interface PhonePairingState {
  state: 'waiting' | 'claimed' | 'confirmed' | 'rejected' | 'done' | 'expired';
  deviceName: string | null;
  comparisonCode?: string;
  info?: { device?: string; os?: string; browser?: string; platform: 'ios' | 'android' | 'other'; standalone: boolean; peer?: { ip: string; country?: string; city?: string } };
}

export interface RemoteInput {
  enabled?: boolean;
  preventSleep?: boolean;
  deviceName?: string;
}

/** Whether Codex can make images now (through a ChatGPT sign-in), or what keeps it from it. */
export type ImagesState = 'ready' | 'not_installed' | 'not_signed_in' | 'check_failed' | 'api_key' | 'unknown';
export interface DocumentsView {
  enabled: boolean;
  state: 'ready' | 'resources_missing' | 'preview_unavailable';
  engine: string;
}

/** The built-in image tool (packages/server/src/images/service.ts): the switch, Codex as a fresh probe finds it, and its setup in Antigravity. */
export interface ImagesView {
  enabled: boolean;
  state: ImagesState;
  /**
   * Whether agents on Antigravity get it (images/agy.ts): `name_taken` when the person has a server of that
   * name there, `other_orqestria` when another Orqestria on the computer set its bridge up there. `error` is
   * there for `failed` only, in the language of the request.
   */
  antigravity: { state: 'off' | 'pending' | 'ready' | 'switched_off' | 'name_taken' | 'other_orqestria' | 'not_installed' | 'failed'; error?: string };
}

/** A change of the image tool's settings: only what changed. */
export interface ImagesInput {
  enabled?: boolean;
}

export type ErrorMode = 'monitor' | 'auto_investigate' | 'auto_fix';
export type ErrorEnvironment = 'local' | 'task' | 'preview' | 'production';

/** The built-in error tracking of one project; no row on the runtime means its defaults. */
export interface ErrorTrackingSettings {
  projectId: string;
  enabled: boolean;
  mode: ErrorMode;
  minLevel: 'warning' | 'error' | 'fatal';
  environments: ErrorEnvironment[];
  browser: boolean;
  /** The project's Sentry integration is on: it is in charge and the built-in tracking is quiet. */
  sentryInCharge: boolean;
}

export interface ErrorTicket {
  id: string;
  projectId: string;
  number: number;
  status: 'open' | 'resolved' | 'ignored';
  kind: 'server' | 'browser';
  level: 'warning' | 'error' | 'fatal';
  type: string;
  message: string;
  route: string | null;
  method: string | null;
  httpStatus: number | null;
  environment: string | null;
  release: string | null;
  frames: Array<{ file: string; function: string | null; line: number | null; column: number | null; inApp: boolean }>;
  count: number;
  firstSeen: string;
  lastSeen: string;
  workItemId: string | null;
  recurrences: number;
}

export interface ErrorsView {
  settings: ErrorTrackingSettings;
  tickets: ErrorTicket[];
  /** Reports the new-ticket limit dropped in the last hour. */
  limited: number;
  /** Whether the default branch carries the error reporter. */
  reporter: { present: boolean };
}

export interface SentryIssue {
  id: string;
  sentryIssueId: string;
  shortId: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  status: string;
  lastSeen: string | null;
  eventCount: number;
  userCount: number | null;
  permalink: string | null;
  release: string | null;
  workItemId: string | null;
  recurrences: number;
  suspectCommits: Array<{ sha: string; subject: string; file: string }>;
}

// ------------------------------------------------------------------ Git page (server gitLog.ts, gitAttribution.ts, gitView.ts)

export interface GitLogCommit {
  sha: string;
  parents: string[];
  /** Local branches whose tip is this commit. */
  refs: string[];
  author: string;
  authorEmail: string;
  /** ISO 8601, the author date. */
  date: string;
  subject: string;
  workItemId: string | null;
  actor: string | null;
  /** Names from `Co-Authored-By` trailers (the e-mail address is left out). */
  coAuthors: string[];
}

export interface GitFileChange {
  /** Two letters from `git status --porcelain=v1`, or one of A M D R C T U for a commit. */
  status: string;
  path: string;
  /** The old path of a rename or copy. */
  from?: string;
}

/** One file's patch, bounded by the server (512 KiB). */
export interface GitFilePatch {
  patch: string;
  truncated: boolean;
}

/**
 * Tokens exactly as the CLIs reported them; `reported` of `runs` runs reported usage, and
 * `<figure>Reported` of them that figure (Codex reports no cache writes and no cost). Nothing is
 * estimated for the rest.
 */
export interface GitTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  runs: number;
  reported: number;
  inputReported: number;
  outputReported: number;
  cacheReadReported: number;
  cacheWriteReported: number;
  costReported: number;
}

export interface GitAgentHead {
  id: string;
  name: string;
  avatarUrl: string | null;
  provider: string;
}

export interface GitExecutionSummary {
  agent: GitAgentHead;
  role: 'lead' | 'reviewer';
  /** The CLI this execution ran on (the work item's policy may differ from the agent's own). */
  provider: string;
  model: string | null;
  /** What the CLI reported for this execution; null when it reported nothing. */
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number } | null;
}

export interface GitCommitAttribution {
  sha: string;
  /**
   * checkpoint: an orchestrator commit of a work item of this Orqestria; merge: an integration or
   * dependency merge; manual: a person's commit (no work item trailer, or one from the Git page,
   * also in a task worktree); foreign: the work item is unknown here (made on another clone).
   */
  kind: 'checkpoint' | 'merge' | 'manual' | 'foreign';
  executions: GitExecutionSummary[];
  /** Null for merges, manual and foreign commits: no agent of this Orqestria ran for them. */
  tokens: GitTokenTotals | null;
}

export interface GitDocRef {
  documentId: string;
  title: string;
  docType: string;
  /** The highest version written or used; null for a document listed only as the item's own. */
  version: number | null;
  /** The work item has an open stale flag on the document (it was built on an older version). */
  stale: boolean;
}

/** What a development (a work item's commits) shows without its card, as the card and the graph rows share it. */
export interface GitDevelopmentBase {
  /** Included in the current production release; absent on older servers. */
  live?: boolean;
  workItemId: string;
  known: boolean;
  title: string;
  parentTitle: string | null;
  type: string | null;
  state: string | null;
  /** Distinct agents with an execution on the item's runs, leads first. */
  agents: GitAgentHead[];
  /** All executions of all runs of the item, plus the Agent Hub replies of its chat task. */
  tokens: GitTokenTotals;
  chatConversationId: string | null;
}

/** A development on the graph page (the server's `GraphDevelopment`): the summary and where its branch stands. */
export interface GitDevelopmentSummary extends GitDevelopmentBase {
  /** The runtime permits requesting integration of this completed branch. */
  canMerge?: boolean;
  /** The work item's task branch; null when it never had a worktree here. */
  branch: string | null;
  tip: string | null;
  /** The branch tip is reachable from the default branch. */
  integrated: boolean;
  /**
   * The Knowledge Base documents it wrote or updated (its card's "Wrote or updated"), newest
   * first, at most three. A server older than the field sends none.
   */
  documents?: Array<{ documentId: string; title: string }>;
  /** How many it wrote or updated in all; a server older than the field sends none (then: as many as `documents`). */
  documentCount?: number;
}

/** A local branch of the project, for the Git page's branch filter. */
export interface GitBranchHead {
  name: string;
  sha: string;
  /** The work item whose task branch it is; null for any other branch. */
  workItemId: string | null;
  /** That work item's title and its parent's; null for any other branch. */
  title: string | null;
  parentTitle: string | null;
}

/** A development's card (a click on a commit or a development row). */
export interface GitDevelopmentCard extends GitDevelopmentBase {
  description: string;
  chat: { conversationId: string; title: string } | null;
  byAgent: Array<{ agent: GitAgentHead; role: 'lead' | 'reviewer'; provider: string; model: string | null; tokens: GitTokenTotals }>;
  /** Replies of the Agent Hub task that produced the item; null when no chat task did. */
  chatTokens: GitTokenTotals | null;
  /** The chat task produced more than one development, and each card shows its replies. */
  chatShared: boolean;
  knowledge: { wrote: GitDocRef[]; builtOn: GitDocRef[] };
  screenshots?: PreviewShot[];
}

export type GitHostingProvider = 'github' | 'gitlab' | 'bitbucket';
export interface GitHostingProviderState {
  provider: GitHostingProvider;
  configured: boolean;
  account: { login: string; authMethod?: 'browser' | 'token'; tokenPurpose?: 'existing' | 'create' } | null;
  authMethods?: ('browser' | 'token')[];
}
export interface GitHostingAuthSession {
  id: string;
  provider: GitHostingProvider;
  status: 'pending' | 'authorized' | 'cancelled' | 'expired' | 'failed';
  verificationUri: string;
  userCode?: string;
  flow?: 'device' | 'browser';
  expiresAt: number;
  error?: string;
}
export interface GitHostingWorkspace {
  id: string;
  slug: string;
  name: string;
}
export interface GitHostingRepository {
  id: string;
  provider: GitHostingProvider;
  name: string;
  fullName: string;
  url: string;
  private: boolean;
  defaultBranch: string | null;
}
export interface GitConnectionPreview {
  provider: GitHostingProvider;
  repositoryId: string;
  repository: GitHostingRepository;
  branch: string;
  head: string;
  remoteName: string;
  existingRemote: boolean;
  canPush: boolean;
  reason?: string;
  reviewId: string;
}
export interface GitConnectionResult {
  remoteName: string;
  branch: string;
  upstream: string | null;
  pushed: boolean;
}

export interface GitSyncState {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

export interface GitGraphPage {
  defaultBranch: string;
  defaultTip: string | null;
  /** Where the project checkout stands against its upstream branch. */
  sync?: GitSyncState;
  /** Where the history was read from; "load more" passes them back. */
  tips: string[];
  commits: GitLogCommit[];
  hasMore: boolean;
  /** By work item id, for the work items named in the page's commits. */
  developments: Record<string, GitDevelopmentSummary>;
  /** By sha. */
  attribution: Record<string, GitCommitAttribution>;
  /** The work item of each task branch, also of one with no commit of its own on the page. */
  branches: Record<string, string>;
  /** The local branch the page was read from (the branch filter), null for all of them. A server older than the field sends none. */
  branch?: string | null;
  /** Every local branch, by name. A server older than the field sends none. */
  heads?: GitBranchHead[];
}

export interface GitStatusSummary {
  unmergedBranches: number | null;
  attention: Array<{ branch: string | null; workItemId: string | null; scope: string | null }>;
  modifiedFiles: number;
  incomplete: boolean;
}

export interface GitWorkingChanges {
  /** 'checkout' for the project folder, else the worktree id. */
  scope: string;
  workItemId: string | null;
  branch: string | null;
  head: string | null;
  files: GitFileChange[];
  /** The work item's open run, if any, and the agent working on it; null for the project folder. */
  activity: { runState: 'active' | 'waiting_approval' | 'paused' | 'blocked' | null; agent: GitAgentHead | null } | null;
  /** Changes in a task worktree whose work item is not being worked on (no open run). */
  forgotten: boolean;
  mergeInProgress: boolean;
  /** The server read only part of the folder's status: `files` misses changes, and the page does not commit from it. */
  incomplete: boolean;
}

export interface GitCommitDetail {
  commit: GitLogCommit;
  files: GitFileChange[];
  attribution: GitCommitAttribution;
  development: GitDevelopmentCard | null;
  knowledge: { wrote: GitDocRef[]; builtOn: GitDocRef[] };
}

export interface GitCommitResult {
  sha: string;
  files: number;
}

export interface GitDevelopmentRef {
  workItemId: string;
  title: string;
  parentTitle: string | null;
  state: string;
}

export interface GitDocumentDevelopments {
  wrote: GitDevelopmentRef[];
  usedBy: Array<GitDevelopmentRef & { version: number; stale: boolean }>;
}

// Roadmap (packages/server/src/roadmap/types.ts, snapshot.ts, leftovers.ts)
export type RoadmapKind = 'group' | 'page' | 'capability';
export type RoadmapSource =
  | { kind: 'conversation'; conversationId: string; messageId?: string }
  | { kind: 'work_item'; workItemId: string }
  | { kind: 'code'; path: string }
  | { kind: 'text'; text: string };
export interface RoadmapPlan { projectId: string; goal: string; audience: string; releaseGoal: string; release: number; version: number; updatedAt: string | null }
export interface RoadmapItem {
  id: string; projectId: string; parentId: string | null; position: number; title: string; description: string; kind: RoadmapKind;
  route: string | null; committed: boolean; origin: 'person' | 'agent' | 'compose'; sources: RoadmapSource[]; createdBy: string;
  version: number; createdAt: string; updatedAt: string; archivedAt: string | null;
}
export interface RoadmapNote { id: string; projectId: string; itemId: string; text: string; author: string; version: number; createdAt: string; updatedAt: string }
export interface RoadmapIdeaProposal {
  id: string; projectId: string; anchorItemId: string | null; title: string; description: string; reason: string;
  status: 'pending' | 'applied' | 'dismissed'; chatMessageId: string | null; createdBy: string; createdAt: string;
  decidedBy: string | null; decidedAt: string | null; appliedItemId: string | null;
}
export interface ArchivedPart { id: string; title: string; archivedAt: string; count: number }
export interface RoadmapCriterion { id: string; projectId: string; itemId: string; position: number; text: string; weight: number; weightReason: string; version: number; createdAt: string; updatedAt: string }
export interface RoadmapLink { itemId: string; workItemId: string; title: string; state: string; type: string; createdAt: string }
export type ComposeOrigin = 'asked' | 'built' | 'suggested';
export interface ComposedItem {
  key: string; parentKey: string | null; parentId: string | null; title: string; kind: RoadmapKind; route: string | null; description: string;
  origin: ComposeOrigin; committed: boolean; sources: RoadmapSource[]; criteria: string[]; workItemIds: string[];
}
export interface ComposePayload { goal: string; audience: string; releaseGoal: string; questions: string[]; items: ComposedItem[] }
export interface ElaboratePayload { description: string; criteria: string[]; children: ComposedItem[]; similarItemId: string | null }
export interface RoadmapAiProposal {
  id: string; projectId: string; kind: 'compose' | 'elaborate'; anchorItemId: string | null;
  status: 'running' | 'pending' | 'applied' | 'dismissed' | 'stale' | 'failed'; baseVersion: number;
  payload: ComposePayload | ElaboratePayload | null; error: { code: 'no_cli' | 'failed' | 'invalid'; detail: string } | null; createdAt: string;
}
export interface RoadmapAiApply {
  selection: string[]; edits: Record<string, { title?: string; committed?: boolean }>;
  keepPlanTexts?: boolean; description?: boolean; criteria?: boolean; target?: 'item' | 'similar';
}
/** What "Make it" did: started a Hub task, or found one open (or open work on the part) to show first. */
export type RoadmapTaskStart =
  | { started: { conversationId: string; taskId: string } }
  | { open: { task: { conversationId: string; taskId: string } | null; work: Array<{ workItemId: string; title: string; state: string }> } };
export type CriterionState = 'open' | 'waiting_merge' | 'verified' | 'confirmed' | 'failed' | 'changed' | 'bug';
export type RowChip = 'idea' | 'unassessed' | 'confirmed' | 'verified' | 'awaiting' | 'planned';
export interface VerificationEvidence { log: string[]; pictures: string[]; failedStep: number | null; reason: string | null; commit: string | null; workItemId: string | null }
export interface ItemProgress { percent: number | null; verified: number; count: number; chip: RowChip }
export interface CriterionMark { state: CriterionState; by: string | null; at: string | null; evidence: VerificationEvidence | null }
export interface RoadmapProgress {
  total: { percent: number | null; verified: number; count: number; unassessed: string[] };
  items: Record<string, ItemProgress>;
  criteria: Record<string, CriterionMark>;
  lost: Array<{ reason: 'changed' | 'failed' | 'bug'; count: number }>;
}
export interface CheckRunSummary { at: string; reason: 'merge' | 'now'; passed: number; failed: number; notRun: Array<{ criterionId: string; reason: string }> }
export interface RoadmapMaintenanceConflict { id: string; workItemId: string; title: string; reason: string }
export interface RoadmapSnapshot {
  /** Absent only when connected to an older runtime. */
  maintenance?: RoadmapMaintenanceConflict[];
  plan: RoadmapPlan; items: RoadmapItem[]; notes: RoadmapNote[]; proposals: RoadmapIdeaProposal[]; archived: ArchivedPart[]; goalSuggestion: string | null;
  criteria: RoadmapCriterion[]; links: RoadmapLink[]; thumbnails: Record<string, string[]>; ai: RoadmapAiProposal[];
  progress: RoadmapProgress; checking: { running: string[]; last: CheckRunSummary | null };
  live: Record<string, LiveState>;
}
export interface LiveState { working: string | null; waiting: 'blocked' | 'approval' | 'hub' | 'unmerged' | null; workTitle: string | null }
export type LeftoverOwner = 'orqestria' | 'claude-code' | 'codex' | 'person_or_tool' | 'unknown';
export type LeftoverReason = 'done' | 'cancelled' | 'failed' | 'archived' | 'blocked' | 'no_work_item' | 'other';
export interface LeftoverWork { id: string; title: string; state: string; conversationId: string | null }
export interface UnmergedBranch { branch: string; ahead: number; lastCommitAt: string; lastAuthor: string; worktreePath: string | null; workItem: LeftoverWork | null; agents: string[]; owner: LeftoverOwner; reason: LeftoverReason }
export interface UncommittedPlace { path: string; scope: 'checkout' | 'worktree'; branch: string | null; files: number; incomplete: boolean; newestAt: string | null; workItem: LeftoverWork | null; agents: string[]; owner: LeftoverOwner }
/** Product files the default branch changed since the Roadmap began that no part owns. */
export interface UnmappedFiles { files: string[]; total: number }
export interface RoadmapLeftovers { branches: UnmergedBranch[]; uncommitted: UncommittedPlace[]; unmapped?: UnmappedFiles; checkedAt: string }

// Security Intelligence (packages/server/src/security.ts)
export type SecurityEcosystem = 'npm' | 'composer' | 'pypi' | 'cargo' | 'go';
export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';
export type SecurityFindingStatus = 'open' | 'investigating' | 'waiting_approval' | 'fixing' | 'resolved' | 'dismissed';
export type SecurityReachability = 'unknown' | 'reachable' | 'not_reachable' | 'verified_safe';
export type SecurityMode = 'monitor' | 'auto_investigate' | 'auto_fix';
export type SecuritySourceKind = 'orqestria' | 'osv' | 'kev' | 'ghsa' | 'custom';

export interface SecuritySourceView {
  id: string;
  name: string;
  kind: SecuritySourceKind;
  url: string;
  enabled: boolean;
  builtin: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  advisoryCount: number;
}

export interface SecurityFindingView {
  id: string;
  projectId: string;
  projectName: string;
  advisoryId: string;
  /** `environment`: about the production environment (a runtime, the server's Linux), not a package. */
  ecosystem: SecurityEcosystem | 'environment';
  packageName: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: SecuritySeverity;
  exploitedKev: boolean;
  title: string;
  summary: string;
  status: SecurityFindingStatus;
  reachability: SecurityReachability;
  evidence: string | null;
  workItemId: string | null;
  leadAgentName: string | null;
  detectedCommit: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Only development uses the package: it does not reach the running application. */
  devOnly: boolean;
  /** The package ships and the problem is critical, high or exploited; the rest are notices. */
  urgent: boolean;
}

export interface ProjectSecurityInventoryView {
  projectId: string;
  projectName: string;
  commitSha: string | null;
  scannedAt: string | null;
  packageCount: number;
  ecosystems: SecurityEcosystem[];
  lockfiles: string[];
  activeFindings: number;
}

export type SecurityAppSurfaceKind = 'internet' | 'frontend' | 'backend' | 'auth' | 'database' | 'integration' | 'cloud' | 'service' | 'worker' | 'queue' | 'gateway' | 'endpoint' | 'controller' | 'logic' | 'repository' | 'model' | 'module';

export interface SecurityAppSurfaceNode {
  id: string;
  kind: SecurityAppSurfaceKind;
  tech: string | null;
  packages: string[];
  exposure: 'public' | 'internal' | 'unknown' | 'host' | 'local';
  findingIds: string[];
  severity: SecuritySeverity | null;
  name?: string;
  parentId?: string;
  source?: string;
  evidence?: 'declared' | 'inferred';
}

export interface SecurityAppSurface {
  projectId: string;
  projectName: string;
  nodes: SecurityAppSurfaceNode[];
  edges: Array<{ from: string; to: string; kind: 'flow' | 'hosts' | 'dependency' | 'reference'; atRisk: boolean; evidence?: 'declared' | 'inferred'; source?: string }>;
  issues?: Array<{ source: string; code: 'invalid' | 'unsupported' | 'limit' | 'unscanned' }>;
}

export interface SecurityOverview {
  active: boolean;
  mode: SecurityMode;
  projectModes: Record<string, SecurityMode>;
  lastSyncedAt: string | null;
  summary: {
    monitoredProjects: number;
    actionRequired: number;
    resolvedCount: number;
  };
  findings: SecurityFindingView[];
  sources: SecuritySourceView[];
  inventory: ProjectSecurityInventoryView[];
  attackSurface: SecurityAppSurface[];
  environments?: SecurityEnvironment[];
}

export type SecurityRuntime = 'php' | 'node' | 'python';

/** A live server Orqestria publishes to over SSH; `environment` is null when it did not answer or its helper is older. */
export interface SecurityProductionServer {
  targetId: string;
  host: string;
  os: { id: string; version: string } | null;
  environment: {
    kernel: string | null;
    rebootRequired: boolean;
    securityUpdates: Array<{ name: string; version: string }> | null;
    runtimes: Partial<Record<SecurityRuntime, string>>;
  } | null;
  reachable: boolean;
}

/** A project's production environment: what its live servers report and what the code declares. */
export interface SecurityEnvironment {
  projectId: string;
  checkedAt: string;
  declared: Array<{ runtime: SecurityRuntime; version: string; exact: boolean; sourceFile: string }>;
  servers: SecurityProductionServer[];
}

export interface ProjectIntakeSession {
  excludedAgentIds?: string[];
  plan?: IntakePlan | null;
  conversationId?: string;
  id: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; options?: string[]; agents?: string[]; attachments?: Attachment[]; replyTo?: string }>;
  proposal: { name: string; description: string; templateId: string | null } | null;
  state: 'discussing' | 'creating' | 'created' | 'uncertain';
  busy?: boolean;
  progress?: 'waiting' | 'running';
  projectId?: string;
}
