/**
 * Sentry integration (MASTER-PRD "Sentry"): per-project, signed webhook ingestion plus
 * reconciliation through the Sentry API, deduplication by issue, Bug card creation, release and
 * commit correlation, and three modes:
 *
 * - monitor: the Bug card is created and waits in the backlog;
 * - auto_investigate (default): a bug run starts and stops for a person after the fix plan
 *   (diagnosis and plan are reviewed before any code changes);
 * - auto_fix (opt-in): the bug run goes through fix and regression without that stop.
 *   Integration into the default branch stays an explicit user action in every mode.
 *
 * A recurrence after the bug is done reopens the same Bug card. Privacy: no user data, request
 * headers, cookies, bodies or frame variables are stored; messages are redacted; and the text
 * reaches agents fenced as data (it can be written by whoever triggers the error).
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { basename } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import { redact } from '@orqestria/providers';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { git } from './git.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { ProjectRegistry } from './projects.ts';
import type { SecretStore } from './secrets.ts';
import type { WorkItem, WorkItemStore } from './workItems.ts';

/**
 * The acceptance criteria of a Bug card Orqestria opens for a reported error (its own tracker or Sentry). Orqestria
 * writes them, not a person, so they hold every honest diagnosis: a report the evidence shows does not come from this
 * project's code (a browser extension, an injected script, a forged or synthetic report, an old release) is done with
 * that verdict and no code change, without an owner sign-off.
 */
export function reportedErrorAcceptance(label: string): string[] {
  return [
    `The root cause of ${label} is identified and backed by evidence, or the evidence shows it does not come from this project's code`,
    `When the cause is in this project's code, a regression test reproduces ${label} and passes after the fix`,
    "When the cause is in this project's code, the fix is scoped to the root cause; otherwise no code changes",
  ];
}

export type SentryMode = 'monitor' | 'auto_investigate' | 'auto_fix';
export const SENTRY_MODES: readonly SentryMode[] = ['monitor', 'auto_investigate', 'auto_fix'];
const LEVELS = ['debug', 'info', 'warning', 'error', 'fatal'] as const;
export type SentryLevel = (typeof LEVELS)[number];

const ACTOR = 'sentry';
const DEFAULT_BASE_URL = 'https://sentry.io';
const MAX_FRAMES = 30;
const SIGNATURE_WINDOW_S = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SentryIntegrationView {
  projectId: string;
  baseUrl: string;
  organization: string;
  project: string;
  mode: SentryMode;
  environments: string[];
  minLevel: SentryLevel;
  /** At most this many errors start a bug run in 24 hours; past it they wait on the board. Null: no limit. */
  dailyRunLimit: number | null;
  enabled: boolean;
  hasWebhookSecret: boolean;
  hasApiToken: boolean;
  /** Path to configure in Sentry, behind a tunnel or reverse proxy to this machine. */
  webhookPath: string;
  lastReconciledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SentryConfigInput {
  organization: string;
  project: string;
  baseUrl?: string;
  mode?: SentryMode;
  environments?: string[];
  minLevel?: SentryLevel;
  /** Null removes the limit; left out keeps the current one. */
  dailyRunLimit?: number | null;
  enabled?: boolean;
  /** Write-only; empty string removes it. */
  webhookSecret?: string;
  apiToken?: string;
}

export interface SentryChoice {
  slug: string;
  name: string;
}

/** One level of what the API token can see: organizations, then projects, then environments. */
export interface SentryOptions {
  organizations?: SentryChoice[];
  projects?: SentryChoice[];
  /** The Sentry project that matches this Orqestria project by name or repository folder. */
  suggestedProject?: string | null;
  environments?: string[];
}

export interface SentryOptionsInput {
  baseUrl?: string;
  /** Not stored; without it the token saved for the same Sentry URL is used. */
  apiToken?: string;
  organization?: string;
  project?: string;
}

export interface Frame {
  filename: string;
  function: string | null;
  lineno: number | null;
  colno: number | null;
  inApp: boolean;
  context: string | null;
}

export interface NormalizedEvent {
  eventId: string | null;
  message: string | null;
  exceptions: Array<{ type: string; value: string; frames: Frame[] }>;
  tags: Record<string, string>;
  request: { method: string | null; url: string | null } | null;
  release: string | null;
  environment: string | null;
  platform: string | null;
  timestamp: string | null;
  /** The text the event was reported with (its extra data, called context in the API), scrubbed and bounded. */
  details: Array<{ key: string; text: string }>;
}

export interface NormalizedIssue {
  issueId: string;
  shortId: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  status: string;
  firstSeen: string | null;
  lastSeen: string | null;
  count: number | null;
  userCount: number | null;
  permalink: string | null;
  release: string | null;
  environment: string | null;
  projectSlug: string | null;
  action: string | null;
  event: NormalizedEvent | null;
}

export interface SentryIssueRecord {
  id: string;
  projectId: string;
  sentryIssueId: string;
  shortId: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  status: string;
  firstSeen: string | null;
  lastSeen: string | null;
  eventCount: number;
  userCount: number | null;
  permalink: string | null;
  release: string | null;
  environment: string | null;
  latestEvent: NormalizedEvent | Record<string, never>;
  suspectCommits: Array<{ sha: string; author: string; date: string; subject: string; file: string }>;
  workItemId: string | null;
  recurrences: number;
  createdAt: string;
  updatedAt: string;
}

export interface IngestOutcome {
  outcome: 'created' | 'updated' | 'reopened' | 'ignored';
  reason?: string;
  issue?: SentryIssueRecord;
  workItemId?: string;
  runStarted?: boolean;
}

interface IntegrationRow {
  project_id: string;
  base_url: string;
  organization: string;
  sentry_project: string;
  mode: SentryMode;
  environments: string;
  min_level: SentryLevel;
  daily_run_limit: number | null;
  webhook_secret_ref: string | null;
  api_token_ref: string | null;
  enabled: number;
  last_reconciled_at: string | null;
  created_at: string;
  updated_at: string;
}

interface IssueRow {
  id: string;
  project_id: string;
  sentry_issue_id: string;
  short_id: string | null;
  title: string;
  culprit: string | null;
  level: string | null;
  status: string;
  first_seen: string | null;
  last_seen: string | null;
  event_count: number;
  user_count: number | null;
  permalink: string | null;
  release: string | null;
  environment: string | null;
  latest_event: string;
  suspect_commits: string;
  work_item_id: string | null;
  recurrences: number;
  created_at: string;
  updated_at: string;
}

export type FetchLike = (url: string, init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface SentryDeps {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  orchestrator: Orchestrator;
  secrets: SecretStore;
  fetch?: FetchLike;
}

/** Removes personal data and credentials from text that came from a crashing program. */
export function scrub(text: string): string {
  return redact(text)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(/\b(bearer|token|password|passwd|secret|api[_-]?key|authorization)\b(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi, '$1$2<redacted>')
    .replace(/([?&])[^=\s&#]+=[^\s&#]*/g, '$1<param>');
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

function rec(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function iso(value: unknown): string | null {
  if (typeof value === 'number') return new Date(value * (value < 1e12 ? 1000 : 1)).toISOString();
  const s = str(value);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const TAG_ALLOWLIST = new Set(['source', 'code', 'environment', 'release', 'level', 'browser', 'browser.name', 'os', 'os.name', 'runtime', 'runtime.name', 'transaction', 'handled', 'mechanism', 'server_name', 'url']);

const MAX_DETAILS = 8;
const MAX_DETAILS_CHARS = 16_000;

/** The string values an event carries as extra data, each cut from its start so the end stays (a log's newest lines). */
function eventDetails(raw: Record<string, unknown>): NormalizedEvent['details'] {
  const entries = Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '').slice(0, MAX_DETAILS);
  const share = Math.floor(MAX_DETAILS_CHARS / Math.max(1, entries.length));
  return entries.map(([key, value]) => {
    const text = scrub(value.trim());
    return { key: scrub(key).slice(0, 80), text: text.length > share ? text.slice(-share) : text };
  });
}

/** A Sentry event (webhook `event`/`error`, or the API's latest event) without personal data. */
export function normalizeEvent(raw: unknown): NormalizedEvent | null {
  const event = rec(raw);
  if (!Object.keys(event).length) return null;
  const exceptions: NormalizedEvent['exceptions'] = [];
  const values = Array.isArray(rec(event.exception).values) ? rec(event.exception).values as unknown[] : [];
  const entries = Array.isArray(event.entries) ? event.entries as unknown[] : [];
  for (const entry of entries) {
    const e = rec(entry);
    if (e.type === 'exception' && Array.isArray(rec(e.data).values)) values.push(...(rec(e.data).values as unknown[]));
  }
  for (const value of values.slice(-5)) {
    const v = rec(value);
    const frames = Array.isArray(rec(v.stacktrace).frames) ? rec(v.stacktrace).frames as unknown[] : [];
    exceptions.push({
      type: scrub(str(v.type) ?? 'Error'),
      value: scrub(str(v.value) ?? ''),
      frames: frames.slice(-MAX_FRAMES).map((f) => {
        const frame = rec(f);
        const context = str(frame.context_line) ?? (Array.isArray(frame.context) ? str((frame.context as unknown[][]).find((c) => c[0] === frame.lineNo)?.[1]) : null);
        return {
          filename: scrub(str(frame.filename) ?? str(frame.module) ?? '?'),
          function: str(frame.function) ? scrub(frame.function as string) : null,
          lineno: num(frame.lineno ?? frame.lineNo),
          colno: num(frame.colno ?? frame.colNo),
          inApp: frame.in_app === true || frame.inApp === true,
          context: context ? scrub(context.trim()).slice(0, 300) : null,
        };
      }),
    });
  }
  const tags: Record<string, string> = {};
  const rawTags = Array.isArray(event.tags) ? event.tags as unknown[] : [];
  for (const tag of rawTags) {
    const [key, value] = Array.isArray(tag) ? tag as unknown[] : [rec(tag).key, rec(tag).value];
    if (typeof key === 'string' && typeof value === 'string' && TAG_ALLOWLIST.has(key)) tags[key] = scrub(value).slice(0, 200);
  }
  const request = rec(event.request);
  const url = str(request.url);
  return {
    eventId: str(event.event_id) ?? str(event.eventID) ?? str(event.id),
    message: (() => {
      const text = str(event.message) ?? str(rec(event.message).formatted) ?? str(rec(event.logentry).formatted);
      return text ? scrub(text).slice(0, 2000) : null;
    })(),
    exceptions,
    tags,
    request: Object.keys(request).length ? { method: str(request.method), url: url ? scrub(url.split(/[?#]/)[0]!) : null } : null,
    release: str(event.release) ?? str(rec(event.release).version),
    environment: str(event.environment) ?? tags.environment ?? null,
    platform: str(event.platform),
    timestamp: iso(event.timestamp ?? event.dateCreated ?? event.datetime),
    details: eventDetails(Object.keys(rec(event.extra)).length ? rec(event.extra) : rec(event.context)),
  };
}

/** An issue from the webhook (`issue` resource) or the issues API. */
export function normalizeIssue(raw: unknown, action: string | null, event: NormalizedEvent | null = null): NormalizedIssue | null {
  const issue = rec(raw);
  const issueId = str(issue.id) ?? (num(issue.id) !== null ? String(issue.id) : null);
  if (!issueId) return null;
  const metadata = rec(issue.metadata);
  return {
    issueId,
    shortId: str(issue.shortId) ?? str(issue.short_id),
    title: scrub(str(issue.title) ?? str(metadata.title) ?? `${str(metadata.type) ?? 'Error'}: ${str(metadata.value) ?? ''}`).slice(0, 300),
    culprit: str(issue.culprit) ? scrub(issue.culprit as string).slice(0, 300) : null,
    level: str(issue.level),
    status: str(issue.status) ?? 'unresolved',
    firstSeen: iso(issue.firstSeen ?? issue.first_seen),
    lastSeen: iso(issue.lastSeen ?? issue.last_seen),
    count: num(issue.count),
    userCount: num(issue.userCount ?? issue.user_count),
    permalink: str(issue.permalink) ?? str(issue.web_url),
    release: event?.release ?? str(rec(issue.lastRelease).version) ?? null,
    environment: event?.environment ?? null,
    projectSlug: str(rec(issue.project).slug) ?? str(issue.project_slug),
    action,
    event,
  };
}

/** An `event_alert` / `error` webhook event, which carries the issue id but not the issue. */
function issueFromEvent(raw: unknown, action: string | null): NormalizedIssue | null {
  const data = rec(raw);
  const event = normalizeEvent(data);
  const issueId = str(data.issue_id) ?? (num(data.issue_id) !== null ? String(data.issue_id) : null) ?? str(data.groupID);
  if (!issueId || !event) return null;
  const first = event.exceptions[event.exceptions.length - 1];
  return {
    issueId,
    shortId: null,
    title: scrub(str(data.title) ?? (first ? `${first.type}: ${first.value}` : event.message ?? 'Error')).slice(0, 300),
    culprit: str(data.culprit) ? scrub(data.culprit as string) : null,
    level: str(data.level),
    status: 'unresolved',
    firstSeen: null,
    lastSeen: event.timestamp,
    count: null,
    userCount: null,
    permalink: str(data.issue_url) ?? str(data.web_url),
    release: event.release,
    environment: event.environment,
    projectSlug: str(rec(data.project).slug) ?? null,
    action,
    event,
  };
}

export function signatureFor(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

/** Credentials are sent to this URL, so it must be https (or a local Sentry). */
function sentryBaseUrl(value: string | undefined): string {
  const baseUrl = (value ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new DomainError('validation_error', m.srv_core_sentry_base_url_invalid());
  }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new DomainError('validation_error', m.srv_core_sentry_https_required());
  }
  return baseUrl;
}

/** Organizations or projects from the Sentry API, keeping only slugs the settings accept. */
function choices(list: unknown): SentryChoice[] {
  const out: SentryChoice[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const slug = str(rec(raw).slug);
    if (!slug || !/^[\w.-]{1,100}$/.test(slug) || out.some((c) => c.slug === slug)) continue;
    out.push({ slug, name: str(rec(raw).name) ?? slug });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * What the integration needs from a token: listing organizations and projects (org:read),
 * environments (project:read) and issues (event:read). Labels are the ones on Sentry's token form.
 */
const PERMISSIONS = [
  { label: 'Organization', resource: 'org' },
  { label: 'Project', resource: 'project' },
  { label: 'Issue & Event', resource: 'event' },
] as const;

/** A message naming what the token lacks, or null when it has everything or its scopes are unknown. */
function missingPermissions(scopes: string[] | null): LocalizedString | null {
  if (!scopes) return null;
  // Write and admin include read.
  const missing = PERMISSIONS.filter((p) => !['read', 'write', 'admin'].some((level) => scopes.includes(`${p.resource}:${level}`)));
  if (!missing.length) return null;
  const names = missing.map((p) => `${p.label}: Read`);
  // The permission names are Sentry's own labels (its interface is English), so they stay as they are.
  const list = names.length > 1 ? m.srv_core_sentry_list_and({ head: names.slice(0, -1).join(', '), last: names.at(-1)! }) : names[0]!;
  return m.srv_core_sentry_token_missing_permissions({ list, scopes: scopes.join(', ') || m.srv_core_sentry_scopes_none() });
}

/** The only project, or the one whose slug or name matches the project name or repository folder. */
export function suggestProject(projects: SentryChoice[], names: string[]): string | null {
  if (projects.length === 1) return projects[0]!.slug;
  const key = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = new Set(names.map(key).filter(Boolean));
  return projects.find((p) => wanted.has(key(p.slug)) || wanted.has(key(p.name)))?.slug ?? null;
}

export class SentryService {
  private readonly d: SentryDeps;
  private readonly fetchImpl: FetchLike;
  private timer: NodeJS.Timeout | null = null;
  private readonly unsubscribe: () => void;

  constructor(deps: SentryDeps) {
    this.d = deps;
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
    // A Bug from Sentry whose fix merged into the default branch marks its issues resolved in the next release,
    // so the release that ships the fix names it (and a person who reported it hears which version fixed it).
    // Done alone is not enough: the merge can still conflict, fail its tests or wait for a person.
    this.unsubscribe = deps.events.subscribe((event) => {
      if (event.type === 'integration.completed' && event.projectId && typeof event.payload.workItemId === 'string' && this.isDefaultBranch(event.projectId, event.payload.targetBranch)) {
        void this.resolveFixed(event.projectId, event.payload.workItemId).catch(() => undefined);
      }
    });
  }

  /** An open Bug made from a person's report of the same problem code in the same version within a day, if any. */
  private personSibling(projectId: string, row: IssueRow): WorkItem | null {
    const event = JSON.parse(row.latest_event) as Partial<NormalizedEvent>;
    const code = event.tags?.source === 'person' ? event.tags.code : undefined;
    if (!code || code === 'note' || !event.release) return null;
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const candidates = this.d.db.prepare(`SELECT work_item_id FROM sentry_issues WHERE project_id = ? AND id != ? AND work_item_id IS NOT NULL AND created_at > ?
      AND json_extract(latest_event, '$.tags.source') = 'person' AND json_extract(latest_event, '$.tags.code') = ? AND json_extract(latest_event, '$.release') = ?
      ORDER BY created_at`).all(projectId, row.id, since, code, event.release) as Array<{ work_item_id: string }>;
    for (const c of candidates) {
      if (!this.d.workItems.onBoard(c.work_item_id)) continue;
      const item = this.d.workItems.get(c.work_item_id);
      if (!['done', 'cancelled'].includes(item.state)) return item;
    }
    return null;
  }

  private isDefaultBranch(projectId: string, branch: unknown): boolean {
    try {
      return typeof branch === 'string' && branch === this.d.projects.get(projectId).defaultBranch;
    } catch {
      return false;
    }
  }

  /** Marks the Sentry issues of a merged Bug resolved in the next release; needs a token that may write issues. */
  private async resolveFixed(projectId: string, workItemId: string): Promise<void> {
    const issues = this.d.db.prepare('SELECT sentry_issue_id FROM sentry_issues WHERE project_id = ? AND work_item_id = ?').all(projectId, workItemId) as Array<{ sentry_issue_id: string }>;
    const row = issues.length ? this.row(projectId) : undefined;
    const token = row?.enabled === 1 ? this.d.secrets.get(row.api_token_ref) : null;
    if (!row || !token) return;
    for (const issue of issues) {
      // A token that may only read is told once, not on every fix, until the connection is saved again.
      const refused = this.d.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'sentry.resolve_failed' AND json_extract(payload, '$.status') = 403 AND created_at >= ? LIMIT 1").get(projectId, row.updated_at);
      if (refused) return;
      const done = this.d.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'sentry.issue_resolved' AND json_extract(payload, '$.sentryIssueId') = ? LIMIT 1").get(projectId, issue.sentry_issue_id);
      if (done) continue;
      let status = 0;
      try {
        const response = await this.fetchImpl(`${row.base_url}/api/0/organizations/${encodeURIComponent(row.organization)}/issues/${encodeURIComponent(issue.sentry_issue_id)}/`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'resolved', statusDetails: { inNextRelease: true } }),
          signal: AbortSignal.timeout(20_000),
        });
        status = response.status;
        if (response.ok) {
          this.d.events.append({ projectId, type: 'sentry.issue_resolved', payload: { sentryIssueId: issue.sentry_issue_id, workItemId }, actor: ACTOR });
          continue;
        }
      } catch {
        status = 0;
      }
      this.d.events.append({ projectId, type: 'sentry.resolve_failed', payload: { sentryIssueId: issue.sentry_issue_id, workItemId, status }, actor: ACTOR });
    }
  }

  /** Retries, when reconciling, the merged Bugs whose issues Sentry did not take as resolved (a 403 is not retried). */
  private async retryResolves(projectId: string): Promise<void> {
    const rows = this.d.db.prepare(`
      SELECT DISTINCT i.work_item_id AS id FROM sentry_issues i
      JOIN events e ON e.project_id = i.project_id AND e.type = 'integration.completed' AND json_extract(e.payload, '$.workItemId') = i.work_item_id
      WHERE i.project_id = ? AND i.work_item_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.project_id = i.project_id AND r.type = 'sentry.issue_resolved' AND json_extract(r.payload, '$.sentryIssueId') = i.sentry_issue_id)
        AND (SELECT COUNT(*) FROM events f WHERE f.project_id = i.project_id AND f.type = 'sentry.resolve_failed' AND json_extract(f.payload, '$.sentryIssueId') = i.sentry_issue_id) BETWEEN 1 AND 3
    `).all(projectId) as Array<{ id: string }>;
    for (const r of rows) await this.resolveFixed(projectId, r.id);
  }

  // ------------------------------------------------------------------ configuration

  get(projectId: string): SentryIntegrationView | null {
    const row = this.row(projectId);
    return row ? this.view(row) : null;
  }

  /** Cached status without consulting credential storage. */
  cachedStatus(projectId: string) {
    const row = this.row(projectId);
    return row ? { enabled: row.enabled === 1, mode: row.mode, minLevel: row.min_level, lastReconciledAt: row.last_reconciled_at } : null;
  }

  configure(projectId: string, input: SentryConfigInput, actor: string): SentryIntegrationView {
    this.d.projects.get(projectId);
    const baseUrl = sentryBaseUrl(input.baseUrl);
    const current = this.row(projectId);
    const replaceSecret = (ref: string | null | undefined, value: string | undefined): string | null => {
      if (value === undefined) return ref ?? null;
      this.d.secrets.delete(ref);
      return value ? this.d.secrets.put(value) : null;
    };
    const webhookRef = replaceSecret(current?.webhook_secret_ref, input.webhookSecret);
    const tokenRef = replaceSecret(current?.api_token_ref, input.apiToken);
    transaction(this.d.db, () => {
      const timestamp = now();
      this.d.db.prepare(`
        INSERT INTO sentry_integrations (project_id, base_url, organization, sentry_project, mode, environments, min_level, daily_run_limit, webhook_secret_ref, api_token_ref, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET base_url = excluded.base_url, organization = excluded.organization, sentry_project = excluded.sentry_project,
          mode = excluded.mode, environments = excluded.environments, min_level = excluded.min_level, daily_run_limit = excluded.daily_run_limit, webhook_secret_ref = excluded.webhook_secret_ref,
          api_token_ref = excluded.api_token_ref, enabled = excluded.enabled, updated_at = excluded.updated_at
      `).run(
        projectId, baseUrl, input.organization.trim(), input.project.trim(),
        input.mode ?? current?.mode ?? 'auto_investigate',
        JSON.stringify(input.environments ?? (current ? JSON.parse(current.environments) as string[] : [])),
        input.minLevel ?? current?.min_level ?? 'error',
        input.dailyRunLimit === undefined ? current?.daily_run_limit ?? null : input.dailyRunLimit,
        webhookRef, tokenRef,
        input.enabled === false ? 0 : input.enabled === true ? 1 : (current?.enabled ?? 1),
        current?.created_at ?? timestamp, timestamp,
      );
      this.d.events.append({
        projectId,
        type: 'sentry.configured',
        payload: { organization: input.organization, project: input.project, mode: input.mode ?? current?.mode ?? 'auto_investigate', hasWebhookSecret: Boolean(webhookRef), hasApiToken: Boolean(tokenRef) },
        actor,
      });
    });
    return this.get(projectId)!;
  }

  /**
   * Lists what the API token can see, so the settings form offers choices instead of slugs to
   * type: the organizations, the projects of one organization, or the environments of one
   * project. Nothing is saved. The stored token is only sent to the Sentry URL it was saved for.
   */
  async options(projectId: string, input: SentryOptionsInput): Promise<SentryOptions> {
    const local = this.d.projects.get(projectId);
    const row = this.row(projectId);
    const baseUrl = input.baseUrl ? sentryBaseUrl(input.baseUrl) : row?.base_url ?? DEFAULT_BASE_URL;
    const token = input.apiToken?.trim() || (row && row.base_url === baseUrl ? this.d.secrets.get(row.api_token_ref) : null);
    if (!token) throw new DomainError('validation_error', m.srv_core_sentry_token_needed());
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const api = `${baseUrl}/api/0`;
    if (!input.organization) {
      const missing = missingPermissions(await this.tokenScopes(api, headers));
      if (missing) throw new DomainError('validation_error', missing);
      return { organizations: choices(await this.getJson(`${api}/organizations/`, headers)) };
    }
    const org = encodeURIComponent(input.organization);
    if (!input.project) {
      const projects = choices(await this.getJson(`${api}/organizations/${org}/projects/`, headers));
      return { projects, suggestedProject: suggestProject(projects, [local.name, basename(local.repoPath)]) };
    }
    const list = await this.getJson(`${api}/projects/${org}/${encodeURIComponent(input.project)}/environments/`, headers);
    const environments = (Array.isArray(list) ? list : []).map((e) => str(rec(e).name)).filter((n): n is string => Boolean(n) && n!.length <= 64);
    return { environments: [...new Set(environments)].sort() };
  }

  issues(projectId: string): SentryIssueRecord[] {
    return (this.d.db.prepare('SELECT * FROM sentry_issues WHERE project_id = ? ORDER BY COALESCE(last_seen, updated_at) DESC').all(projectId) as unknown as IssueRow[]).map(toIssue);
  }

  scopedIssues(projectId: string, workItemIds?: readonly string[], issueId?: string): SentryIssueRecord[] {
    const ids = workItemIds ? JSON.stringify(workItemIds) : null;
    const rows = this.d.db.prepare(`
      SELECT * FROM sentry_issues WHERE project_id = ? AND (? IS NULL OR id = ?)
      AND (? IS NULL OR work_item_id IN (SELECT value FROM json_each(?)))
      ORDER BY COALESCE(last_seen, updated_at) DESC, id
    `).all(projectId, issueId ?? null, issueId ?? null, ids, ids) as unknown as IssueRow[];
    return rows.map(toIssue);
  }

  issueForWorkItem(workItemId: string): SentryIssueRecord | null {
    const row = this.d.db.prepare('SELECT * FROM sentry_issues WHERE work_item_id = ?').get(workItemId) as IssueRow | undefined;
    return row ? toIssue(row) : null;
  }

  // ------------------------------------------------------------------ webhook

  /**
   * Verifies and ingests one webhook delivery. The signature (HMAC-SHA256 of the raw body with
   * the integration's client secret) is the only authentication, so the route needs no token.
   */
  async handleWebhook(projectId: string, headers: Record<string, string | string[] | undefined>, rawBody: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const row = this.row(projectId);
    if (!row || !row.enabled) return { status: 404, body: { error: 'No enabled Sentry integration for this project' } };
    const secret = this.d.secrets.get(row.webhook_secret_ref);
    if (!secret) return { status: 409, body: { error: 'The webhook secret is not configured' } };
    const header = (name: string) => {
      const value = headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const signature = header('sentry-hook-signature') ?? '';
    const expected = signatureFor(secret, rawBody);
    const given = Buffer.from(signature, 'utf8');
    const wanted = Buffer.from(expected, 'utf8');
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return { status: 401, body: { error: 'Invalid signature' } };
    const timestamp = Number(header('sentry-hook-timestamp'));
    if (Number.isFinite(timestamp) && timestamp > 0 && Math.abs(Date.now() / 1000 - timestamp) > SIGNATURE_WINDOW_S) {
      return { status: 401, body: { error: 'Stale delivery (timestamp outside 5 minutes)' } };
    }
    const requestId = header('request-id') ?? `body:${createHash('sha256').update(rawBody).digest('hex')}`;
    const resource = header('sentry-hook-resource') ?? 'unknown';
    if (this.d.db.prepare('SELECT 1 FROM sentry_deliveries WHERE request_id = ?').get(requestId)) {
      return { status: 200, body: { duplicate: true } };
    }
    let payload: Record<string, unknown>;
    try {
      payload = rec(JSON.parse(rawBody));
    } catch {
      return { status: 400, body: { error: 'Body is not JSON' } };
    }
    const action = str(payload.action);
    const data = rec(payload.data);
    let issue: NormalizedIssue | null = null;
    if (resource === 'issue') issue = normalizeIssue(data.issue, action);
    else if (resource === 'event_alert') issue = issueFromEvent(data.event, action);
    else if (resource === 'error') issue = issueFromEvent(data.error, action);
    const result: IngestOutcome = issue
      ? await this.ingest(projectId, issue, `webhook:${resource}`)
      : { outcome: 'ignored', reason: `resource ${resource} is not handled` };
    this.d.db.prepare('INSERT OR IGNORE INTO sentry_deliveries (request_id, project_id, resource, action, sentry_issue_id, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(requestId, projectId, resource, action, issue?.issueId ?? null, result.reason ? `${result.outcome}: ${result.reason}` : result.outcome, now());
    return { status: 202, body: { outcome: result.outcome, ...(result.reason ? { reason: result.reason } : {}), ...(result.workItemId ? { workItemId: result.workItemId } : {}) } };
  }

  // ------------------------------------------------------------------ reconciliation

  /** Pulls unresolved issues from the Sentry API, for deliveries that never arrived. */
  async reconcile(projectId: string, actor = ACTOR): Promise<{ checked: number; outcomes: Record<string, number> }> {
    const row = this.row(projectId);
    if (!row) throw new DomainError('not_found', m.srv_core_sentry_not_configured());
    const token = this.d.secrets.get(row.api_token_ref);
    if (!token) throw new DomainError('conflict', m.srv_core_sentry_reconcile_token());
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const base = `${row.base_url}/api/0`;
    const list = await this.getJson(`${base}/projects/${encodeURIComponent(row.organization)}/${encodeURIComponent(row.sentry_project)}/issues/?query=${encodeURIComponent('is:unresolved')}&statsPeriod=14d&limit=25`, headers);
    const outcomes: Record<string, number> = {};
    const issues = Array.isArray(list) ? list : [];
    for (const raw of issues) {
      const id = str(rec(raw).id);
      if (!id) continue;
      const known = this.d.db.prepare('SELECT work_item_id, last_seen FROM sentry_issues WHERE project_id = ? AND sentry_issue_id = ?').get(projectId, id) as { work_item_id: string | null; last_seen: string | null } | undefined;
      let event: NormalizedEvent | null = null;
      const lastSeen = iso(rec(raw).lastSeen);
      if (!known || (lastSeen && lastSeen !== known.last_seen)) {
        try {
          event = normalizeEvent(await this.getJson(`${base}/organizations/${encodeURIComponent(row.organization)}/issues/${encodeURIComponent(id)}/events/latest/`, headers));
        } catch {
          event = null; // the issue alone is still enough for a Bug card
        }
      }
      const issue = normalizeIssue(raw, 'reconcile', event);
      if (!issue) continue;
      const result = await this.ingest(projectId, issue, 'reconcile');
      outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
    }
    this.d.db.prepare('UPDATE sentry_integrations SET last_reconciled_at = ? WHERE project_id = ?').run(now(), projectId);
    await this.retryResolves(projectId).catch(() => undefined);
    this.d.events.append({ projectId, type: 'sentry.reconciled', payload: { checked: issues.length, outcomes }, actor });
    return { checked: issues.length, outcomes };
  }

  /** Background reconciliation for integrations with an API token. */
  startPolling(intervalMs = 15 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const rows = this.d.db.prepare('SELECT project_id FROM sentry_integrations WHERE enabled = 1 AND api_token_ref IS NOT NULL').all() as Array<{ project_id: string }>;
      for (const r of rows) void this.reconcile(r.project_id).catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Stops listening for done Bugs; for a runtime that closes for good. */
  close(): void {
    this.stop();
    this.unsubscribe();
  }

  // ------------------------------------------------------------------ ingestion

  async ingest(projectId: string, issue: NormalizedIssue, source: string): Promise<IngestOutcome> {
    const integration = this.row(projectId);
    if (!integration) return { outcome: 'ignored', reason: 'no integration' };
    if (issue.projectSlug && issue.projectSlug !== integration.sentry_project) {
      return { outcome: 'ignored', reason: `issue belongs to Sentry project ${issue.projectSlug}` };
    }
    const environments = JSON.parse(integration.environments) as string[];
    if (environments.length && issue.environment && !environments.includes(issue.environment)) {
      return { outcome: 'ignored', reason: `environment ${issue.environment} is not monitored` };
    }
    if (issue.level && LEVELS.includes(issue.level as SentryLevel) && LEVELS.indexOf(issue.level as SentryLevel) < LEVELS.indexOf(integration.min_level)) {
      return { outcome: 'ignored', reason: `level ${issue.level} is below ${integration.min_level}` };
    }
    const project = this.d.projects.get(projectId);
    const suspects = issue.event ? await this.suspectCommits(project.repoPath, project.defaultBranch, issue.event) : [];

    let created: WorkItem | null = null;
    let reopened: WorkItem | null = null;
    const record = transaction(this.d.db, () => {
      const timestamp = now();
      const existing = this.d.db.prepare('SELECT * FROM sentry_issues WHERE project_id = ? AND sentry_issue_id = ?').get(projectId, issue.issueId) as IssueRow | undefined;
      const latestEvent = issue.event ? JSON.stringify(issue.event) : existing?.latest_event ?? '{}';
      const suspectJson = suspects.length ? JSON.stringify(suspects) : existing?.suspect_commits ?? '[]';
      let id = existing?.id;
      if (!existing) {
        id = randomUUID();
        this.d.db.prepare(`
          INSERT INTO sentry_issues (id, project_id, sentry_issue_id, short_id, title, culprit, level, status, first_seen, last_seen, event_count, user_count,
            permalink, release, environment, latest_event, suspect_commits, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, issue.issueId, issue.shortId, issue.title, issue.culprit, issue.level, issue.status, issue.firstSeen, issue.lastSeen,
          issue.count ?? 1, issue.userCount, issue.permalink, issue.release, issue.environment, latestEvent, suspectJson, timestamp, timestamp);
      } else {
        this.d.db.prepare(`
          UPDATE sentry_issues SET short_id = COALESCE(?, short_id), title = ?, culprit = COALESCE(?, culprit), level = COALESCE(?, level), status = ?,
            first_seen = COALESCE(first_seen, ?), last_seen = COALESCE(?, last_seen), event_count = MAX(event_count, COALESCE(?, event_count + 1)),
            user_count = COALESCE(?, user_count), permalink = COALESCE(?, permalink), release = COALESCE(?, release), environment = COALESCE(?, environment),
            latest_event = ?, suspect_commits = ?, updated_at = ? WHERE id = ?
        `).run(issue.shortId, issue.title, issue.culprit, issue.level, issue.status, issue.firstSeen, issue.lastSeen, issue.count,
          issue.userCount, issue.permalink, issue.release, issue.environment, latestEvent, suspectJson, timestamp, existing.id);
      }
      const row = this.d.db.prepare('SELECT * FROM sentry_issues WHERE id = ?').get(id!) as unknown as IssueRow;
      const resolvedInSentry = ['resolved', 'ignored', 'archived'].includes(issue.status) || ['resolved', 'ignored', 'archived'].includes(issue.action ?? '');
      if (resolvedInSentry) {
        this.d.events.append({ projectId, type: 'sentry.issue_updated', payload: { sentryIssueId: issue.issueId, status: issue.status, workItemId: row.work_item_id, source }, actor: ACTOR });
        return row;
      }
      // An archived or deleted bug is off the board: a new occurrence gets a new, visible bug.
      const linked = row.work_item_id && this.d.workItems.onBoard(row.work_item_id) ? this.d.workItems.get(row.work_item_id) : null;
      const sibling = linked ? null : this.personSibling(projectId, row);
      if (sibling) {
        // Several people reporting the same problem in the same version: one Bug, each person's words on it.
        this.d.db.prepare('UPDATE sentry_issues SET work_item_id = ? WHERE id = ?').run(sibling.id, row.id);
        const note = (JSON.parse(row.latest_event) as Partial<NormalizedEvent>).details?.find((d) => d.key === 'note')?.text;
        this.d.db.prepare('INSERT INTO comments (id, project_id, work_item_id, author, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), projectId, sibling.id, ACTOR, 'comment', `Sentry ${issue.shortId ?? issue.issueId}: another person reported the same problem${note ? `:\n\n${note}` : '.'}`, timestamp);
        this.d.events.append({ projectId, type: 'sentry.issue_joined', payload: { sentryIssueId: issue.issueId, workItemId: sibling.id, source }, actor: ACTOR });
      } else if (!linked) {
        created = this.d.workItems.create({
          projectId,
          type: 'bug',
          title: `[Sentry ${issue.shortId ?? issue.issueId}] ${issue.title}`.slice(0, 300),
          description: bugDescription(toIssue(row)),
          acceptance: reportedErrorAcceptance(issue.shortId ?? 'the error'),
          priority: issue.level === 'fatal' ? 'urgent' : 'high',
          template: 'bug',
          approvalPhases: integration.mode === 'auto_investigate' ? ['fix_plan'] : [],
          source: 'sentry',
        }, ACTOR);
        this.d.db.prepare('UPDATE sentry_issues SET work_item_id = ? WHERE id = ?').run(created.id, row.id);
        this.d.events.append({ projectId, type: 'sentry.issue_linked', payload: { sentryIssueId: issue.issueId, shortId: issue.shortId, workItemId: created.id, mode: integration.mode, source }, actor: ACTOR });
      } else if (linked.state === 'done' && isRecurrence(issue, linked)) {
        reopened = this.d.workItems.reopen(linked.id, {
          actor: ACTOR,
          reason: `Sentry ${issue.shortId ?? issue.issueId} recurred after the fix`,
          approvalPhases: integration.mode === 'auto_investigate' ? ['fix_plan'] : [],
        });
        this.d.db.prepare('UPDATE sentry_issues SET recurrences = recurrences + 1 WHERE id = ?').run(row.id);
        this.d.db.prepare('INSERT INTO comments (id, project_id, work_item_id, author, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), projectId, linked.id, ACTOR, 'comment', `Sentry ${issue.shortId ?? issue.issueId} occurred again after this bug was done (last seen ${issue.lastSeen ?? 'now'}${issue.release ? `, release ${issue.release}` : ''}). Reopened.`, timestamp);
        this.d.events.append({ projectId, type: 'sentry.issue_recurred', payload: { sentryIssueId: issue.issueId, workItemId: linked.id, source }, actor: ACTOR });
      } else {
        this.d.events.append({ projectId, type: 'sentry.issue_updated', payload: { sentryIssueId: issue.issueId, status: issue.status, count: row.event_count, workItemId: linked.id, source }, actor: ACTOR });
      }
      return this.d.db.prepare('SELECT * FROM sentry_issues WHERE id = ?').get(row.id) as unknown as IssueRow;
    });

    const target = (created ?? reopened) as WorkItem | null;
    let runStarted = false;
    const limit = integration.daily_run_limit ?? null;
    if (target && integration.mode !== 'monitor' && limit !== null && this.runsSince(projectId, DAY_MS) >= limit) {
      // Past the day's limit the bug waits on the board, as in monitor mode, until a person starts it.
      this.d.events.append({ projectId, type: 'sentry.run_deferred', payload: { workItemId: target.id, limit }, actor: ACTOR });
    } else if (target && integration.mode !== 'monitor') {
      try {
        // At the Board settings "tasks at once" limit the bug waits in Ready for a free agent.
        // Counted before the await, so two errors arriving together cannot both pass the daily limit.
        this.d.events.append({ projectId, type: 'sentry.run_started', payload: { workItemId: target.id }, actor: ACTOR });
        const started = await this.d.orchestrator.startOrQueue(target.id, ACTOR, { template: 'bug' });
        runStarted = !('queued' in started);
      } catch (error) {
        this.d.events.append({
          projectId,
          type: 'sentry.run_not_started',
          payload: { workItemId: target.id, reason: error instanceof Error ? error.message : String(error) },
          actor: ACTOR,
        });
      }
    }
    return {
      outcome: created ? 'created' : reopened ? 'reopened' : 'updated',
      issue: toIssue(record),
      ...(target ? { workItemId: target.id } : record.work_item_id ? { workItemId: record.work_item_id } : {}),
      runStarted,
    };
  }

  /** Release/commit correlation: recent commits on the default branch touching in-app frames. */
  private async suspectCommits(repoPath: string, branch: string, event: NormalizedEvent): Promise<SentryIssueRecord['suspectCommits']> {
    const frames = event.exceptions.flatMap((e) => e.frames).filter((f) => f.inApp).reverse();
    if (!frames.length) return [];
    const listed = await git(repoPath, ['ls-tree', '-r', '--name-only', branch], { allowFailure: true, timeoutMs: 15_000 });
    if (listed.exitCode !== 0) return [];
    const files = listed.stdout.split('\n').filter(Boolean);
    const matched: string[] = [];
    for (const frame of frames) {
      const name = frame.filename.replace(/^(?:webpack|app|file):\/+/, '').replace(/^\.?\//, '').replace(/^~\//, '');
      const hit = files.find((f) => f === name || f.endsWith(`/${name}`) || (name.includes('/') && name.endsWith(`/${f}`)));
      if (hit && !matched.includes(hit)) matched.push(hit);
      if (matched.length >= 2) break;
    }
    const out: SentryIssueRecord['suspectCommits'] = [];
    for (const file of matched) {
      const log = await git(repoPath, ['log', '-n', '3', '--format=%H%x1f%an%x1f%aI%x1f%s', branch, '--', file], { allowFailure: true, timeoutMs: 15_000 });
      for (const line of log.stdout.split('\n').filter(Boolean)) {
        const [sha, author, date, subject] = line.split('\x1f');
        if (sha && !out.some((c) => c.sha === sha)) out.push({ sha, author: author ?? '', date: date ?? '', subject: scrub(subject ?? ''), file });
      }
    }
    return out.slice(0, 5);
  }

  /**
   * The token's scopes as the API index reports them (an undocumented endpoint), or null when
   * they cannot be read; then the real requests decide.
   */
  private async tokenScopes(api: string, headers: Record<string, string>): Promise<string[] | null> {
    try {
      const scopes = rec(rec(await this.getJson(`${api}/`, headers)).auth).scopes;
      return Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : null;
    } catch {
      return null;
    }
  }

  private async getJson(url: string, headers: Record<string, string>): Promise<unknown> {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new DomainError('conflict', m.srv_core_sentry_unreachable({ origin: new URL(url).origin }));
    }
    if (!response.ok) {
      const { status } = response;
      throw new DomainError('conflict', status === 401 ? m.srv_core_sentry_api_rejected()
        : status === 403 ? m.srv_core_sentry_api_forbidden({ needs: PERMISSIONS.map((p) => `${p.label}: Read`).join(', ') })
          : status === 404 ? m.srv_core_sentry_api_not_found() : m.srv_core_sentry_api_status({ status }));
    }
    return response.json();
  }

  /** How many automatic bug runs this project's Sentry errors started (or queued) in the last `ms`. */
  private runsSince(projectId: string, ms: number): number {
    const since = new Date(Date.now() - ms).toISOString();
    const row = this.d.db.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND type = 'sentry.run_started' AND created_at > ?").get(projectId, since) as { n: number };
    return row.n;
  }

  private row(projectId: string): IntegrationRow | undefined {
    return this.d.db.prepare('SELECT * FROM sentry_integrations WHERE project_id = ?').get(projectId) as IntegrationRow | undefined;
  }

  private view(row: IntegrationRow): SentryIntegrationView {
    return {
      projectId: row.project_id,
      baseUrl: row.base_url,
      organization: row.organization,
      project: row.sentry_project,
      mode: row.mode,
      environments: JSON.parse(row.environments) as string[],
      minLevel: row.min_level,
      dailyRunLimit: row.daily_run_limit ?? null,
      enabled: row.enabled === 1,
      hasWebhookSecret: Boolean(row.webhook_secret_ref && this.d.secrets.get(row.webhook_secret_ref)),
      hasApiToken: Boolean(row.api_token_ref && this.d.secrets.get(row.api_token_ref)),
      webhookPath: `/hooks/sentry/${row.project_id}`,
      lastReconciledAt: row.last_reconciled_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

/** A recurrence: Sentry reports it unresolved again, or it was seen after the bug was done. */
function isRecurrence(issue: NormalizedIssue, bug: WorkItem): boolean {
  if (issue.action === 'unresolved' || issue.action === 'regression') return true;
  const seen = issue.lastSeen ?? issue.event?.timestamp ?? null;
  return seen !== null && seen > bug.updatedAt;
}

function bugDescription(issue: SentryIssueRecord): string {
  const lines = [
    `Reported by Sentry${issue.permalink ? ` (${issue.permalink})` : ''}.`,
    `Issue: ${issue.shortId ?? issue.sentryIssueId} — ${issue.title}`,
  ];
  if (issue.culprit) lines.push(`Culprit: ${issue.culprit}`);
  lines.push(`Level: ${issue.level ?? 'unknown'} · events: ${issue.eventCount}${issue.userCount !== null ? ` · affected users: ${issue.userCount}` : ''}`);
  if (issue.firstSeen || issue.lastSeen) lines.push(`First seen ${issue.firstSeen ?? '?'} · last seen ${issue.lastSeen ?? '?'}`);
  if (issue.release) lines.push(`Release: ${issue.release}`);
  if (issue.environment) lines.push(`Environment: ${issue.environment}`);
  const event = issue.latestEvent as Partial<NormalizedEvent>;
  for (const ex of event.exceptions ?? []) {
    lines.push('', `${ex.type}: ${ex.value}`);
    for (const f of [...ex.frames].reverse().slice(0, 15)) {
      lines.push(`  at ${f.function ?? '?'} (${f.filename}${f.lineno !== null ? `:${f.lineno}` : ''}${f.colno !== null ? `:${f.colno}` : ''})${f.inApp ? '' : ' [library]'}${f.context ? `\n      ${f.context}` : ''}`);
    }
  }
  if (event.request?.url) lines.push('', `Request: ${event.request.method ?? ''} ${event.request.url}`.trim());
  if (event.message && !(event.exceptions ?? []).length) lines.push('', `Message: ${event.message}`);
  if (event.details?.length) {
    lines.push('', 'Reported with the event:');
    for (const d of event.details) lines.push('', `${d.key}:`, d.text);
  }
  if (issue.suspectCommits.length) {
    lines.push('', 'Recent commits touching the in-app frames:');
    for (const c of issue.suspectCommits) lines.push(`- ${c.sha.slice(0, 10)} ${c.subject} (${c.author}, ${c.date.slice(0, 10)}) — ${c.file}`);
  }
  return lines.join('\n').slice(0, 19_000);
}

function toIssue(row: IssueRow): SentryIssueRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    sentryIssueId: row.sentry_issue_id,
    shortId: row.short_id,
    title: row.title,
    culprit: row.culprit,
    level: row.level,
    status: row.status,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    eventCount: row.event_count,
    userCount: row.user_count,
    permalink: row.permalink,
    release: row.release,
    environment: row.environment,
    latestEvent: JSON.parse(row.latest_event) as NormalizedEvent,
    suspectCommits: JSON.parse(row.suspect_commits) as SentryIssueRecord['suspectCommits'],
    workItemId: row.work_item_id,
    recurrences: row.recurrences,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
