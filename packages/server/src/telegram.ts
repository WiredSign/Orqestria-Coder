/**
 * Cortex on Telegram: one bot for the whole Orqestria (ContentTrail gives every agent its own bot;
 * here Cortex speaks for all projects), and beside it, when the person wants one, a bot of a project's
 * own that speaks as the project's lead and knows only that project. Each bot is a TelegramBot; the
 * TelegramService holds them and tells each piece of news once: a project's news goes to its own bot
 * when that bot is linked and on, and to Cortex only otherwise. The person makes a bot with BotFather and saves its token
 * (Settings › Telegram), then links their own chat by opening the bot with the `/start <code>` link
 * the page shows. From then on:
 *
 * - a text message goes to Cortex in the chosen project (the Agent Hub, as if typed there), and
 *   Cortex's reply comes back; replying to one of the bot's messages continues that conversation;
 * - a Hub task that failed or waits for the person (start, merge, stuck, autonomy) is told at once,
 *   with buttons that answer it; a few other notices (go-live, browser hand-off, a missing CLI,
 *   security and error tickets) are told as text;
 * - news that asks nothing of the person (a task started, a part of it ready, a task done) is held
 *   and told together, in the lead's own words, as a project manager reports: after a burst settles,
 *   with a pause between two reports, never in the night; the morning summary tells what the night held.
 *
 * Orqestria runs on the person's machine without a public address, so updates are fetched by long
 * polling (getUpdates), never by a webhook. Only the linked chat is listened to; anyone else gets
 * one line saying the bot is not theirs. The token lives in the secret store and never reaches a
 * view, an event, a table or an error message.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { m, verbatim } from '@orqestria/i18n';
import { blockReason, cliMissing, defaultRecoveryChoices, resumesBySetup, stuckNeed, type BlockDetail } from './blockReasons.ts';
import { boardOptions } from './boardSettings.ts';
import type { ChatService } from './chat.ts';
import { hostReasonText, PROVIDER_LABEL, TASK_WAITING, TASK_WORKING, taskMachineReasonText, type ChatTask, type TaskQuestion } from './chatTasks.ts';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore, StoredEvent } from './events.ts';
import { layout } from './layout.ts';
import { withLocale } from './locale.ts';
import type { Notice, NoticeService } from './notices.ts';
import type { ProjectRegistry } from './projects.ts';
import type { SecretStore } from './secrets.ts';
import { projectBrowserTestRoute, type ProjectBrowserTestRoute } from './workflow/browserTestRoute.ts';
import { data } from './workflow/prompts.ts';

const API = 'https://api.telegram.org';
/** BotFather's tokens: the bot's numeric id, a colon, and a long secret. */
const TOKEN_FORMAT = /^\d{5,}:[A-Za-z0-9_-]{30,}$/;
/** Telegram's limit is 4096 characters a message; a little room is left. */
const CHUNK = 4000;
const POLL_SECONDS = 25;
/** The daily summary goes out at the first look from this hour of the computer's day. */
const SUMMARY_HOUR = 8;
/** Task titles a summary line names before it counts the rest. */
const SUMMARY_TITLES = 3;
/** How often the bots look whether a summary or a report is due. */
const LOOK_MS = 5 * 60_000;
/** A report waits this long after the previous one, so the person is not bothered more often. */
const REPORT_GAP_MS = 75 * 60_000;
/** ...and until no news came for this long, so a burst of news goes out as one message. */
const REPORT_SETTLE_MS = 10 * 60_000;
/** News held this long goes out even while more keeps coming. */
const REPORT_MAX_HOLD_MS = 3 * 3_600_000;
/** From this hour of the evening to SUMMARY_HOUR the lead does not write; the morning summary tells the night. */
const QUIET_HOUR = 21;
const REPORT_MAX_NEWS = 60;
const REPORT_MAX_CHARS = 3_500;
const REPORT_STORY_CHARS = 1_500;
/** The language the lead writes its report in: the person's (model input, not shown). */
const REPORT_LANGUAGE = { en: 'English', hu: 'Hungarian (informal "te")', de: 'German (informal "du")' } as const;
const quietAt = (at: Date) => at.getHours() < SUMMARY_HOUR || at.getHours() >= QUIET_HOUR;
const localDay = (at: Date) => `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;
/** Bot messages remembered for "reply to continue that conversation". */
const MAX_MESSAGES = 1000;
const LOCALES = ['en', 'hu', 'de'] as const;
const ACTOR = 'telegram';
type UnblockQuestion = Extract<TaskQuestion, { kind: 'unblock' }>;
/** News that asks nothing of the person, held for the lead's next report (telegram_state `report_news`). */
interface HeldNews {
  kind: 'started' | 'part' | 'done';
  projectId: string;
  taskId: string;
  conversationId: string;
  title: string;
  at: string;
  parts?: string[];
  part?: string;
  done?: number;
  total?: number;
}
/** One task's held news, folded: what the report says of it. */
interface TaskNews { projectId: string; title: string; startedAt?: string; parts?: string[]; part?: string; done?: number; total?: number; doneAt?: string }

interface RouteCardContext {
  current: ProjectBrowserTestRoute;
  observed?: { route: ProjectBrowserTestRoute; exitCode: number | null; timedOut: boolean };
}


const OWNER_REASONS = {
  live_data: m.srv_chat_risk_data, publish: m.srv_chat_risk_publish, money: m.srv_chat_risk_money,
  access: m.srv_chat_risk_access, irreversible_publish: m.srv_chat_risk_irreversible_publish,
  privacy: m.srv_chat_risk_privacy, legal: m.srv_chat_risk_legal, policy: m.srv_chat_risk_policy,
  scope: m.srv_chat_risk_scope, direction: m.srv_chat_risk_direction, irreversible_risk: m.srv_chat_risk_irreversible,
};

/** Bound reported text and redact machine-shaped private values before rendering a card. */
function shortCardText(value: string, limit = 220): string {
  // keyword-ok: redact machine-shaped URLs and file paths; only removes private text.
  const clean = value.replace(/https?:\/\/[^\s]+|(?:\/Users\/|\/home\/|\/Volumes\/|\/tmp\/|[A-Za-z]:\\)[^\s]+/g, '…')
    .replace(/\b(?:Bearer\s+)?(?:\d{5,}:[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{40,})(?![A-Za-z0-9_-])/gi, '…')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1).trimEnd()}…`;
}

/** Structured host summaries; model-written obstacles remain explicitly attributed reports. */
function telegramBlockText(detail: BlockDetail | null): string | null {
  switch (detail?.code) {
    case 'check_unavailable': return detail.reason === 'timed_out' ? m.srv_telegram_recovery_tests_timed_out() : m.srv_telegram_recovery_tests_not_started();
    case 'tests_rounds': return m.srv_telegram_recovery_tests_failed({ rounds: detail.rounds });
    case 'verification_source_changed': return m.srv_telegram_recovery_changed_source();
    case 'verification_failed': return detail.check === 'preview' ? m.srv_telegram_recovery_preview() : m.srv_telegram_recovery_roadmap();
    case 'evidence_missing':
    case 'completion_verification_missing': return m.srv_telegram_recovery_proof();
    case 'dynamic_reviews_missing':
    case 'dynamic_final_reviewer_missing':
    case 'review_rounds':
    case 'review_stagnation':
    case 'review_repeated': return m.srv_telegram_recovery_reviewer();
    case 'goal_blocked': return detail.obstacle.trim()
      ? m.srv_telegram_recovery_reported_obstacle({ obstacle: shortCardText(detail.obstacle) })
      : m.srv_telegram_recovery_goal();
    case 'lead_question': return shortCardText(detail.question);
    case 'review_decision': return shortCardText(detail.questions.join(' '));
    case 'no_engine': return m.srv_telegram_recovery_provider();
    case 'browser_wait_timed_out': return m.srv_telegram_recovery_browser();
    case 'tests_database': return m.srv_telegram_recovery_database();
    case 'tests_desktop_apps': return m.srv_telegram_recovery_desktop_apps();
    default: return null;
  }
}

/** npm test and other broad commands don't prove they launched a browser. */
function namesBrowserSuite(command: unknown): boolean {
  return Array.isArray(command) && command.some(part => typeof part === 'string'
    // keyword-ok: exact executable and npm script names from a host-recorded command.
    && /^(?:playwright|@playwright\/test|cypress|test:browser|test:playwright)(?:\.cmd)?$/i.test(part));
}

/** Project policy is deliberately rendered independently of what the host actually observed. */
function routeCardText(context: RouteCardContext | null): { observation: string | null; policy: string | null; next: string | null } {
  const evidence = context?.observed;
  const exit = evidence?.exitCode;
  const observation = !evidence ? null : typeof exit !== 'number'
    ? evidence.timedOut ? m.srv_telegram_route_host_timeout() : m.srv_telegram_route_host_no_exit()
    : evidence.timedOut ? m.srv_telegram_route_host_exit_timeout({ exit }) : m.srv_telegram_route_host_exit({ exit });
  const policy = !evidence ? null : evidence.route.projectDesktopAppsAllowed
    ? m.srv_telegram_route_snapshot_on() : m.srv_telegram_route_snapshot_off();
  const next = !context ? null : context.current.projectDesktopAppsAllowed
    ? m.srv_telegram_route_allowed_next() : m.srv_telegram_route_blocked_next();
  return { observation, policy, next };
}

/** Bind a button to the shown choices and host generation, not merely to a mutable choice index. */
function unblockCardKey(question: UnblockQuestion, detail: BlockDetail | null, route: RouteCardContext | null): string {
  const block = detail?.code === 'goal_blocked' ? [detail.code, detail.phase, detail.agent, shortCardText(detail.obstacle)] : detail;
  return createHash('sha256').update(JSON.stringify([
    question.workItemId, question.recovery, question.machineReason, question.hostReason, question.ownerField, question.stopReason,
    question.waitingForAgentId, question.resumePlanning, question.businessCheck, question.businessCheck ? question.why : null,
    question.held, block, question.choices, route,
  ])).digest('hex').slice(0, 16);
}

export type TelegramFetch = (url: string, init: { method: 'POST'; headers?: Record<string, string>; body: string | FormData; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface TelegramChat { id: number; type: string }
interface TelegramUser { id: number; first_name: string; username?: string }
interface TelegramMessage { message_id: number; chat: TelegramChat; from?: TelegramUser; text?: string; reply_to_message?: { message_id: number } }
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; data?: string; message?: TelegramMessage };
}
type Button = { text: string; callback_data: string };

export interface TelegramView {
  /** A bot token is saved. */
  configured: boolean;
  /** The person's switch: off, the bot neither listens nor tells. */
  enabled: boolean;
  bot: { username: string; name: string } | null;
  /** The person's chat the bot talks to; null until they open the link and press Start. */
  linked: { name: string; username: string | null } | null;
  /** The link that links the person's chat (t.me with the start code); null once linked. */
  linkUrl: string | null;
  /** Where the person's messages go now. */
  project: { id: string; name: string } | null;
  /** Why the bot does not listen now: Telegram refused the token, or cannot be reached. */
  problem: 'token_rejected' | 'unreachable' | null;
  /** Cortex: the projects whose news their own bot tells instead. A project's bot: its lead (null without one). */
  ownBots?: Array<{ id: string; name: string }>;
  lead?: { id: string; name: string; avatarUrl: string | null } | null;
}

export interface TelegramInput {
  /** A new token, or null to remove the bot. */
  botToken?: string | null;
  enabled?: boolean;
  /** A project's bot: the lead's portrait as a JPEG data URL, made by the page; it becomes the bot's picture. */
  photo?: string;
}

/** The project's lead, whose name and picture a project's bot takes, and who writes its reports. */
export interface TelegramLead { id: string; name: string; avatarUrl: string | null; role?: string }

interface TelegramDeps {
  db: Db;
  events: EventStore;
  secrets: SecretStore;
  projects: ProjectRegistry;
  chat: ChatService;
  notices: NoticeService;
  fetch?: TelegramFetch;
  /** Cortex's picture as a JPEG (the Bot API takes only .jpg for a static profile photo); null when it cannot be read. */
  photo?: () => Uint8Array | null;
  /** The project's lead; null when it has none. */
  lead?: (projectId: string) => TelegramLead | null;
  /** The lead writes a report on its own engines (ProjectLeadMemoryService.lightAnswer); null when none could. */
  write?: (projectId: string, prompt: string) => Promise<string | null>;
}

/** What a bot asks of the service: whether another bot already uses a username. */
interface BotHost {
  takenBy(username: string, scope: string): boolean;
}

/** A Bot API answer that was not ok: its HTTP status (0: no answer) and nothing else, never the URL with the token. */
class TelegramApiError extends Error {
  readonly status: number;
  /** A 429's `parameters.retry_after`: the seconds Telegram asks to wait. */
  readonly retryAfter: number | null;
  constructor(status: number, retryAfter: number | null = null) {
    super(`Telegram API error ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }

  /** No answer, too many requests or a server fault may pass; a refusal (blocked bot, bad request) will not. */
  get passing(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/** A message is sent at most this many times; a passing failure waits SEND_BACKOFF_MS, doubled each time, or a 429's retry_after. */
const SEND_TRIES = 4;
const SEND_BACKOFF_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

const defaultFetch: TelegramFetch = (url, init) => fetch(url, init);

/**
 * One bot: Cortex's (scope '') or a project's (scope: the project's id). Its rows in telegram_state are
 * its keys with the scope in front (`p:<projectId>:`); Cortex's keep the bare keys they always had.
 */
class TelegramBot {
  private readonly d: TelegramDeps;
  private readonly fetch: TelegramFetch;
  private readonly host: BotHost;
  /** '' for Cortex, else the project's id. */
  readonly scope: string;
  readonly pending = new Set<Promise<unknown>>();
  /** The status each task was last told in, so a repeated event is not told again. */
  private readonly told = new Map<string, string>();
  private active = false;
  private reporting = false;
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private problem: TelegramView['problem'] = null;

  constructor(deps: TelegramDeps, scope: string, host: BotHost) {
    this.d = deps;
    this.fetch = deps.fetch ?? defaultFetch;
    this.scope = scope;
    this.host = host;
  }

  /** A project's bot, not Cortex. */
  private get forProject(): boolean {
    return this.scope !== '';
  }

  /** Linked, on and with a token: news of its project reaches the person through it. */
  reachable(): boolean {
    return this.enabled() && this.chatId() !== null && this.token() !== null;
  }

  // ------------------------------------------------------------ settings

  view(): TelegramView {
    const configured = this.state('token_ref') !== null;
    const username = this.state('bot_username');
    const chatId = this.state('chat_id');
    const code = this.state('link_code');
    const projectId = this.forProject ? this.scope : this.state('project');
    const project = projectId ? this.activeProject(projectId) : null;
    return {
      configured,
      enabled: this.enabled(),
      bot: configured && username ? { username, name: this.state('bot_name') ?? username } : null,
      linked: chatId ? { name: this.state('chat_name') ?? '', username: this.state('chat_username') } : null,
      linkUrl: configured && username && !chatId && code ? `https://t.me/${username}?start=${code}` : null,
      project: project ? { id: project.id, name: project.name } : null,
      problem: configured ? this.problem : null,
      ...(this.forProject ? { lead: this.lead() } : {}),
    };
  }

  async update(input: TelegramInput, actor: string): Promise<TelegramView> {
    if (input.botToken === null) {
      const ref = this.state('token_ref');
      transaction(this.d.db, () => {
        if (this.forProject) this.d.db.prepare('DELETE FROM telegram_state WHERE key LIKE ?').run(`${this.prefix()}%`);
        else this.d.db.prepare("DELETE FROM telegram_state WHERE key NOT LIKE 'p:%'").run();
        this.d.db.prepare('DELETE FROM telegram_messages WHERE bot = ?').run(this.scope);
        this.d.db.prepare('DELETE FROM telegram_conversations WHERE bot = ?').run(this.scope);
        this.changed(actor);
      });
      this.d.secrets.delete(ref);
      this.problem = null;
      this.restartPolling();
      return this.view();
    }
    if (typeof input.botToken === 'string') await this.saveToken(input.botToken.trim(), actor, input.photo);
    if (typeof input.enabled === 'boolean') {
      transaction(this.d.db, () => {
        this.setState('enabled', input.enabled ? '1' : '0');
        this.changed(actor);
      });
    }
    this.restartPolling();
    return this.view();
  }

  /** Forgets the linked chat; the page offers a new link. */
  unlink(actor: string): TelegramView {
    transaction(this.d.db, () => {
      for (const key of ['chat_id', 'chat_name', 'chat_username', 'pending_text']) this.deleteState(key);
      this.setState('link_code', newCode());
      this.d.db.prepare('DELETE FROM telegram_messages WHERE bot = ?').run(this.scope);
      this.changed(actor);
    });
    return this.view();
  }

  /** A line from Cortex to the linked chat, so the person sees it works. */
  async test(): Promise<TelegramView> {
    const token = this.token();
    if (!token) throw new DomainError('validation_error', m.srv_telegram_not_configured());
    if (!this.chatId()) throw new DomainError('validation_error', m.srv_telegram_not_linked());
    try {
      await this.send(this.text(() => this.forProject ? m.srv_telegram_project_test({ name: this.botName() }) : m.srv_telegram_test()));
    } catch {
      throw new DomainError('internal_error', m.srv_telegram_send_failed());
    }
    return this.view();
  }

  private async saveToken(token: string, actor: string, photo: string | undefined): Promise<void> {
    if (!TOKEN_FORMAT.test(token)) throw new DomainError('validation_error', m.srv_telegram_token_invalid());
    let me: { username?: string; first_name?: string };
    try {
      me = await this.api<{ username?: string; first_name?: string }>(token, 'getMe', {});
    } catch (error) {
      if (error instanceof TelegramApiError && error.status > 0 && error.status < 500) throw new DomainError('validation_error', m.srv_telegram_token_rejected());
      throw new DomainError('validation_error', m.srv_telegram_unreachable());
    }
    const username = me.username ?? '';
    // Two bots on one token would take each other's updates.
    if (this.host.takenBy(username, this.scope)) throw new DomainError('validation_error', m.srv_telegram_token_in_use({ bot: `@${username}` }));
    // A webhook set elsewhere would keep getUpdates from working; the commands and description are a courtesy.
    await this.api(token, 'deleteWebhook', {}).catch(() => undefined);
    await this.describeBot(token);
    const previousRef = this.state('token_ref');
    const sameBot = this.state('bot_username') === username;
    // A new bot becomes Cortex with the Orqestria logo, or the project's lead with its portrait, as
    // ContentTrail syncs an agent's name and avatar: no /setuserpic step for the person. Telegram keeps
    // them, so a token saved again does not upload again (a project's page sends a new portrait then).
    const name = this.botName();
    if (!sameBot && me.first_name !== name) await this.api(token, 'setMyName', { name: name.slice(0, 64) }).catch(() => undefined);
    const picture = this.forProject ? jpegFromDataUrl(photo) : sameBot ? null : (this.d.photo ?? readCortexPhoto)();
    if (picture) await this.setPhoto(token, picture);
    const ref = this.d.secrets.put(token);
    try {
      transaction(this.d.db, () => {
        this.setState('token_ref', ref);
        this.setState('bot_username', username);
        this.setState('bot_name', sameBot ? me.first_name ?? name : name);
        if (this.state('enabled') === null) this.setState('enabled', '1');
        if (!sameBot) {
          // Another bot: its chat with the person, its update offset and its messages are new.
          for (const key of ['chat_id', 'chat_name', 'chat_username', 'offset', 'pending_text']) this.deleteState(key);
          this.d.db.prepare('DELETE FROM telegram_messages WHERE bot = ?').run(this.scope);
        }
        if (!this.state('chat_id')) this.setState('link_code', newCode());
        this.changed(actor);
      });
    } catch (error) {
      this.d.secrets.delete(ref);
      throw error;
    }
    if (previousRef && previousRef !== ref) this.d.secrets.delete(previousRef);
    this.problem = null;
  }

  /** The bot's command menu and description in every language Orqestria speaks. */
  private async describeBot(token: string): Promise<void> {
    for (const locale of [undefined, ...LOCALES]) {
      const say = <T>(fn: () => T) => withLocale(locale ?? 'en', fn);
      const language = locale ? { language_code: locale } : {};
      const commands = say(() => [
        ...(this.forProject ? [] : [{ command: 'projects', description: m.srv_telegram_cmd_projects() }]),
        { command: 'new', description: m.srv_telegram_cmd_new() },
        { command: 'status', description: m.srv_telegram_cmd_status() },
        { command: 'help', description: m.srv_telegram_cmd_help() },
      ]);
      await this.api(token, 'setMyCommands', { commands, ...language }).catch(() => undefined);
      const description = say(() => this.forProject ? m.srv_telegram_project_description({ project: this.projectName() }) : m.srv_telegram_description());
      await this.api(token, 'setMyShortDescription', { short_description: description.slice(0, 120), ...language }).catch(() => undefined);
    }
  }

  private async setPhoto(token: string, photo: Uint8Array): Promise<void> {
    const form = new FormData();
    form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://cortex' }));
    form.append('cortex', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), 'cortex.jpg');
    await this.upload(token, 'setMyProfilePhoto', form).catch((error: unknown) => console.error('telegram: the profile photo was not set', error instanceof Error ? error.message : error));
  }

  // ------------------------------------------------------------ polling

  /** The lock-owning server listens (main.ts, and when the power comes back on). */
  start(): void {
    this.active = true;
    this.restartPolling();
  }


  stop(): void {
    this.active = false;
    this.stopPolling();
  }

  private restartPolling(): void {
    this.stopPolling();
    if (!this.active || !this.enabled() || !this.token()) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.poll(abort.signal).catch((error: unknown) => console.error('telegram: polling stopped', error instanceof Error ? error.message : error));
  }

  private stopPolling(): void {
    this.abort?.abort();
    this.abort = null;
    this.loop = null;
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let backoff = 0;
    while (!signal.aborted) {
      const token = this.token();
      if (!token) return;
      try {
        const offset = Number(this.state('offset') ?? 0);
        const updates = await this.api<TelegramUpdate[]>(token, 'getUpdates', { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] }, signal);
        this.problem = null;
        backoff = 0;
        for (const update of updates) {
          // First, so an update that fails is not fetched again and again.
          this.setState('offset', String(update.update_id + 1));
          await this.handle(update).catch((error: unknown) => console.error('telegram: an update failed', error instanceof Error ? error.message : error));
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && (error.status === 401 || error.status === 404)) {
          this.problem = 'token_rejected';
          return;
        }
        this.problem = 'unreachable';
        backoff = Math.min(60_000, backoff ? backoff * 2 : 2_000);
        await sleep(backoff, signal);
      }
    }
  }

  // ------------------------------------------------------------ incoming

  /** One update from Telegram: a message or a button press. */
  async handle(update: TelegramUpdate): Promise<void> {
    if (!this.enabled() || !this.token()) return;
    if (update.callback_query) return this.track(this.press(update.callback_query));
    const message = update.message;
    if (!message || message.chat.type !== 'private') return;
    const text = message.text?.trim() ?? '';
    const chatId = this.chatId();
    if (chatId === null) {
      const code = /^\/start\s+(\S+)$/.exec(text)?.[1];
      if (code && code === this.state('link_code')) return this.track(this.link(message));
      return this.track(this.sendTo(message.chat.id, this.text(() => m.srv_telegram_stranger())).then(() => undefined));
    }
    if (message.chat.id !== chatId) return;
    if (!text) return this.track(this.send(this.text(() => m.srv_telegram_text_only())));
    const command = /^\/(\w+)(?:@\w+)?(?:\s|$)/.exec(text)?.[1]?.toLowerCase();
    if (command === 'start' || command === 'help' || (command === 'projects' && this.forProject)) return this.track(this.send(this.helpText()));
    if (command === 'projects') return this.track(this.pickProject());
    if (command === 'status') return this.track(this.status());
    if (command === 'new') return this.track(this.newConversation());
    const replyTo = message.reply_to_message ? this.remembered(message.reply_to_message.message_id) : null;
    if (replyTo && this.activeProject(replyTo.projectId)) return this.track(this.toHub(replyTo.projectId, text, replyTo.conversationId));
    const projectId = this.currentProject();
    if (this.forProject && !projectId) return this.track(this.send(this.text(() => m.srv_telegram_no_projects())));
    // Remembered, so a project added later does not make the bot ask again.
    if (projectId) { if (!this.forProject) this.setState('project', projectId); return this.track(this.toHub(projectId, text)); }
    this.setState('pending_text', text);
    return this.track(this.pickProject());
  }

  private async link(message: TelegramMessage): Promise<void> {
    const from = message.from;
    transaction(this.d.db, () => {
      this.setState('chat_id', String(message.chat.id));
      this.setState('chat_name', from?.first_name ?? '');
      if (from?.username) this.setState('chat_username', from.username);
      this.deleteState('link_code');
      this.changed(ACTOR);
    });
    const name = from?.first_name ?? '';
    await this.send(this.text(() => this.forProject ? m.srv_telegram_project_welcome({ name, lead: this.botName(), project: this.projectName() }) : m.srv_telegram_welcome({ name })));
    if (!this.forProject && !this.currentProject()) await this.pickProject();
  }

  private async press(query: NonNullable<TelegramUpdate['callback_query']>): Promise<void> {
    const chatId = this.chatId();
    if (chatId === null || query.from.id !== chatId) return;
    const [kind, id, value, card] = (query.data ?? '').split(':');
    let label: string;
    let next: string | null;
    try {
      ({ label, next } = await this.answerButton(kind ?? '', id ?? '', value ?? '', card));
    } catch (error) {
      await this.call('answerCallbackQuery', { callback_query_id: query.id, text: errorText(error).slice(0, 190), show_alert: true }).catch(() => undefined);
      return;
    }
    await this.call('answerCallbackQuery', { callback_query_id: query.id, text: this.text(() => m.srv_telegram_answered({ choice: label })) }).catch(() => undefined);
    if (query.message) await this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: query.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
    // A lasting word under the card: the choice was taken, and what happens now. The toast above fades in a moment.
    if (next) await this.send(this.text(() => m.srv_telegram_pressed({ choice: label, next: next! })), query.message ? { replyTo: query.message.message_id } : {}).catch(() => undefined);
  }

  /** What a button does; returns its label for the "→ choice" line and what happens now (null: the bot already said). */
  private async answerButton(kind: string, id: string, value: string, card?: string): Promise<{ label: string; next: string | null }> {
    const goesOn = () => this.text(() => m.srv_telegram_pressed_goes_on());
    if (kind === 'p' && !this.forProject) {
      const project = this.activeProject(id);
      if (!project) throw new DomainError('not_found', m.srv_telegram_no_projects());
      this.setState('project', project.id);
      const pending = this.state('pending_text');
      this.deleteState('pending_text');
      await this.send(this.text(() => m.srv_telegram_project_set({ project: project.name })));
      // The person switched (/projects): what waits there, so they see where it stands at once. A pick
      // the bot asked for to place a message just sends that message on.
      if (pending) await this.toHub(project.id, pending);
      else await this.status(project.id);
      return { label: project.name, next: null };
    }
    const task = this.d.chat.tasks.get(id);
    // A project's bot answers only its own project's tasks.
    if (this.forProject && task.projectId !== this.scope) throw new DomainError('not_found', this.text(() => m.srv_telegram_already_answered()));
    const already = () => new DomainError('conflict', this.text(() => m.srv_telegram_already_answered()));
    if (kind === 'a') {
      if (task.status !== 'awaiting_start' && task.status !== 'awaiting_merge') throw already();
      this.d.chat.answer(task.id, value === 'y' ? 'yes' : 'no', ACTOR);
      return this.text(() => value !== 'y' ? { label: m.srv_telegram_button_not_now(), next: m.srv_telegram_pressed_waits() }
        : task.status === 'awaiting_merge' ? { label: m.srv_telegram_button_merge(), next: m.srv_telegram_pressed_merging() }
        : { label: m.srv_telegram_button_start(), next: m.srv_telegram_pressed_starts() });
    }
    if (kind === 'c') {
      if (task.status !== 'choosing') throw already();
      const autonomy = value === 'autonomous' || value === 'approval' ? value : 'auto';
      this.d.chat.choose(task.id, autonomy, ACTOR);
      return this.text(() => ({ label: autonomyLabel(autonomy), next: m.srv_telegram_pressed_starts() }));
    }
    if (kind === 'u') {
      const question = task.question;
      if (task.status !== 'awaiting_unblock' || question?.kind !== 'unblock') throw already();
      const detail = this.blockedDetail(question);
      if (card !== unblockCardKey(question, detail, this.browserRouteForCard(task.projectId, question, detail))) {
        throw new DomainError('conflict', this.text(() => m.srv_telegram_recovery_stale()));
      }
      const budgetUsed = question.machineReason?.kind === 'budget_used';
      if (value === 's') {
        this.d.chat.unblock(task.id, 'stop', ACTOR, { expectedRecovery: question.recovery, requireReference: true });
        return this.text(() => ({ label: m.srv_telegram_button_stop(), next: m.srv_telegram_pressed_stopped() }));
      }
      if ((value === 'm' || value === 'r') && budgetUsed) {
        this.d.chat.unblock(task.id, 'more_runs', ACTOR, { expectedRecovery: question.recovery, requireReference: true });
        return { label: this.text(() => m.hub_task_unblock_more_runs()), next: goesOn() };
      }
      // "Done" after a step on the machine, or Try again where the card offers it.
      const setup = !question.machineReason && stuckNeed(detail) === 'setup';
      if (value === 'r' && (setup || this.offerRetry(question, detail))) {
        this.d.chat.unblock(task.id, 'retry', ACTOR, { expectedRecovery: question.recovery, requireReference: true });
        return { label: this.text(() => (setup ? m.srv_telegram_button_done() : m.srv_telegram_button_retry())), next: goesOn() };
      }
      const picked = /^\d+$/.test(value) ? this.text(() => this.unblockChoices(question, detail))[Number(value)] : null;
      if (!picked) throw already();
      this.d.chat.unblock(task.id, picked.choice, ACTOR, { expectedRecovery: question.recovery, requireReference: true });
      return { label: picked.label, next: goesOn() };
    }
    throw already();
  }

  /** To the project's Agent Hub: Cortex hears it, a project's bot speaks to its lead. */
  private async toHub(projectId: string, text: string, conversationId?: string): Promise<void> {
    const chatId = this.chatId();
    if (chatId !== null) await this.call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);
    const continued = conversationId ?? this.state(`conversation:${projectId}`) ?? undefined;
    const agentId = this.forProject ? this.lead()?.id ?? null : null;
    // A reply still running in the conversation (a teammate Cortex invited, say) does not refuse the message:
    // it waits behind it, as in the Hub.
    const send = (conversation: string | undefined) => this.d.chat.send(projectId, { message: text, agentId, queue: true, ...(conversation ? { conversationId: conversation } : {}) }, ACTOR);
    try {
      let result;
      try {
        result = await send(continued);
      } catch (error) {
        // The conversation was deleted in the Hub meanwhile: a new one.
        if (!continued || !(error instanceof DomainError) || error.code !== 'not_found') throw error;
        result = await send(undefined);
      }
      const id = result.conversation.id;
      this.setState(`conversation:${projectId}`, id);
      this.d.db.prepare('INSERT OR IGNORE INTO telegram_conversations (bot, conversation_id, project_id, created_at) VALUES (?, ?, ?, ?)').run(this.scope, id, projectId, now());
    } catch (error) {
      await this.send(this.text(() => m.srv_telegram_failed({ error: errorText(error) })));
    }
  }

  private async pickProject(): Promise<void> {
    const projects = this.d.projects.list().filter((p) => p.status === 'active');
    if (!projects.length) return void await this.send(this.text(() => m.srv_telegram_no_projects()));
    const current = this.currentProject();
    const keyboard = projects.slice(0, 30).map((p) => [{ text: p.id === current ? `• ${p.name}` : p.name, callback_data: `p:${p.id}` }]);
    await this.send(this.text(() => m.srv_telegram_pick_project()), { keyboard });
  }

  private async newConversation(): Promise<void> {
    const projectId = this.currentProject();
    if (!projectId) return this.pickProject();
    this.deleteState(`conversation:${projectId}`);
    await this.send(this.text(() => m.srv_telegram_new_conversation({ project: this.activeProject(projectId)!.name })));
  }

  /** Every Hub task that waits for the person now, each with its buttons; `only`: of that project alone. */
  private async status(only?: string): Promise<void> {
    const marks = TASK_WAITING.map(() => '?').join(', ');
    const projectId = this.forProject ? this.scope : only;
    const mine = projectId ? ' AND project_id = ?' : '';
    const rows = this.d.db.prepare(`SELECT id FROM chat_tasks WHERE status IN (${marks}) AND dismissed = 0${mine} ORDER BY updated_at DESC LIMIT 10`).all(...TASK_WAITING, ...(projectId ? [projectId] : [])) as Array<{ id: string }>;
    let told = 0;
    for (const { id } of rows) {
      const task = this.d.chat.tasks.get(id);
      if (!this.activeProject(task.projectId)) continue;
      const message = this.taskMessage(task);
      if (!message) continue;
      await this.send(message.text, { keyboard: message.keyboard, projectId: task.projectId, conversationId: task.conversationId });
      told++;
    }
    const project = only && !this.forProject ? this.activeProject(only)?.name : undefined;
    if (!told) await this.send(this.text(() => project ? m.srv_telegram_status_none_project({ project }) : m.srv_telegram_status_none()));
  }

  /**
   * Once a day, from the morning on: what got done since the last word, what the team works on and what waits for the
   * person, in the lead's words (by task title, in plain words when no model can write). It tells the news held over
   * the night too. A day when nothing moved and nothing waits sends nothing.
   */
  async summarize(now = new Date()): Promise<void> {
    if (!this.active || !this.enabled() || this.chatId() === null || now.getHours() < SUMMARY_HOUR) return;
    const last = this.state('summary_at');
    const today = localDay(now);
    if (last && localDay(new Date(last)) === today) return;
    this.setState('summary_at', now.toISOString());
    const since = last ?? new Date(now.getTime() - 86_400_000).toISOString();
    const projects = this.forProject ? [this.activeProject(this.scope)].filter((p) => p !== null) : this.d.projects.list().filter((p) => p.status === 'active');
    const titles = (projectId: string, statuses: readonly string[], after?: string) => (this.d.db.prepare(
      `SELECT title FROM chat_tasks WHERE project_id = ? AND dismissed = 0 AND status IN (${statuses.map(() => '?').join(', ')})${after ? ' AND updated_at > ?' : ''} ORDER BY updated_at DESC`,
    ).all(projectId, ...statuses, ...(after ? [after] : [])) as Array<{ title: string }>).map((r) => r.title);
    const news = this.held().filter((item) => projects.some((p) => p.id === item.projectId));
    const parts: string[] = [];
    const facts: string[] = [];
    const told: string[] = [];
    for (const project of projects) {
      const done = titles(project.id, ['done'], since);
      const working = titles(project.id, TASK_WORKING);
      const waiting = titles(project.id, TASK_WAITING);
      const held = news.filter((item) => item.projectId === project.id);
      if (!done.length && !working.length && !waiting.length && !held.length) continue;
      told.push(project.id);
      const quoted = (names: string[]) => names.map((name) => JSON.stringify(name)).join(', ');
      facts.push([
        `Project ${JSON.stringify(project.name)}:`,
        done.length ? `- Finished since the last morning update: ${quoted(done)}` : null,
        working.length ? `- The team works on: ${quoted(working)}` : null,
        waiting.length ? `- Waiting for the person (they already have a message with buttons for each; only say that it waits): ${quoted(waiting)}` : null,
        held.length ? this.newsFacts(held, false) : null,
      ].filter((line) => line !== null).join('\n'));
      if (!done.length && !working.length && !waiting.length) continue;
      const list = (names: string[]) => names.slice(0, SUMMARY_TITLES).join(', ') + (names.length > SUMMARY_TITLES ? ` (+${names.length - SUMMARY_TITLES})` : '');
      parts.push(this.text(() => [
        this.forProject ? null : m.srv_telegram_summary_project({ project: project.name }),
        done.length ? m.srv_telegram_summary_done({ count: done.length, tasks: list(done) }) : null,
        working.length ? m.srv_telegram_summary_working({ count: working.length, tasks: list(working) }) : null,
        waiting.length ? m.srv_telegram_summary_waiting({ count: waiting.length, tasks: list(waiting) }) : null,
      ].filter((line) => line !== null).join('\n')));
    }
    if (!told.length) return;
    const waits = projects.some((p) => titles(p.id, TASK_WAITING).length);
    const fallback = parts.length
      ? this.text(() => [m.srv_telegram_summary_title(), ...parts, waits ? m.srv_telegram_summary_waiting_hint() : null].filter((l) => l !== null).join('\n\n'))
      : this.newsText(news);
    const text = await this.leadWrites(told, facts.join('\n\n'), true) ?? fallback;
    await this.send(text);
    this.setState('report_at', now.toISOString());
    this.release(news);
  }

  /**
   * The held news in one message, in the lead's words, once it is due: a burst has settled (or news waited long
   * enough), the previous report is a while ago, and it is not the night.
   */
  async report(at = new Date()): Promise<void> {
    if (!this.active || !this.enabled() || this.chatId() === null || this.reporting || quietAt(at)) return;
    const news = this.held().filter((item) => this.activeProject(item.projectId));
    if (!news.length) return;
    const last = this.state('report_at');
    if (last && at.getTime() - Date.parse(last) < REPORT_GAP_MS) return;
    const times = news.map((item) => Date.parse(item.at));
    if (at.getTime() - Math.max(...times) < REPORT_SETTLE_MS && at.getTime() - Math.min(...times) < REPORT_MAX_HOLD_MS) return;
    this.reporting = true;
    try {
      const projectIds = [...new Set(news.map((item) => item.projectId))];
      const text = await this.leadWrites(projectIds, this.newsFacts(news, !this.forProject), false) ?? this.newsText(news);
      const latest = news.at(-1)!;
      await this.send(text, { projectId: latest.projectId, conversationId: latest.conversationId });
      this.setState('report_at', at.toISOString());
      this.release(this.held());
    } finally {
      this.reporting = false;
    }
  }

  private held(): HeldNews[] {
    try {
      const list = JSON.parse(this.state('report_news') ?? '[]') as unknown;
      return Array.isArray(list) ? list as HeldNews[] : [];
    } catch {
      return [];
    }
  }

  private hold(item: HeldNews): void {
    this.setState('report_news', JSON.stringify([...this.held(), item].slice(-REPORT_MAX_NEWS)));
  }

  /** Forgets the news a report told; what came while it was written waits for the next. */
  private release(told: HeldNews[]): void {
    const gone = new Set(told.map((item) => JSON.stringify(item)));
    const left = this.held().filter((item) => !gone.has(JSON.stringify(item)));
    if (left.length) this.setState('report_news', JSON.stringify(left));
    else this.deleteState('report_news');
  }

  /** Each task's news folded into one: a task that got done is told as done, not as started too. */
  private byTask(news: HeldNews[]): TaskNews[] {
    const tasks = new Map<string, TaskNews>();
    for (const item of news) {
      const task = tasks.get(item.taskId) ?? { projectId: item.projectId, title: item.title };
      task.title = item.title;
      if (item.kind === 'started') { task.startedAt ??= item.at; task.parts = item.parts; }
      if (item.kind === 'part') { task.part = item.part; task.done = item.done; task.total = item.total; }
      if (item.kind === 'done') task.doneAt = item.at;
      tasks.set(item.taskId, task);
    }
    return [...tasks.values()];
  }

  /** The held news for the lead's prompt (model input, English); titles are the people's and the agents' own words. */
  private newsFacts(news: HeldNews[], byProject: boolean): string {
    const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 5);
    const minutes = (from: string, to: string) => Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
    const line = (task: TaskNews) => {
      const title = JSON.stringify(task.title);
      if (task.doneAt) return `- ${title}: finished at ${clock(task.doneAt)}${task.startedAt ? `, ${minutes(task.startedAt, task.doneAt)} minutes after it started` : ''}${task.parts && task.parts.length > 1 ? `; it had ${task.parts.length} parts: ${task.parts.map((p) => JSON.stringify(p)).join(', ')}` : ''}.`;
      if (task.part) return `- ${title}: in progress, ${task.done} of ${task.total} parts ready; the latest ready part: ${JSON.stringify(task.part)}.`;
      return `- ${title}: started at ${clock(task.startedAt!)}${task.parts && task.parts.length > 1 ? `; its parts: ${task.parts.map((p) => JSON.stringify(p)).join(', ')}` : ''}.`;
    };
    const tasks = this.byTask(news);
    if (!byProject) return tasks.map(line).join('\n');
    return [...new Set(tasks.map((t) => t.projectId))].map((projectId) =>
      [`Project ${JSON.stringify(this.activeProject(projectId)?.name ?? '')}:`, ...tasks.filter((t) => t.projectId === projectId).map(line)].join('\n')).join('\n\n');
  }

  /** The held news in plain words of Orqestria's own, when no model can write the report. */
  private newsText(news: HeldNews[]): string {
    return this.text(() => this.byTask(news).map((task) => {
      const project = this.activeProject(task.projectId)?.name ?? '';
      if (task.doneAt) return m.srv_telegram_task_done({ project, title: task.title });
      if (task.part) return m.srv_telegram_task_part_done({ project, title: task.title, done: task.done ?? 0, total: task.total ?? 0, part: task.part });
      const parts = task.parts ?? [];
      return [m.srv_telegram_task_started({ project, title: task.title }),
        parts.length > 1 ? m.srv_telegram_task_parts({ count: parts.length }) : null,
        parts.length > 1 ? parts.slice(0, 8).map((title) => `• ${title}`).join('\n') : null].filter(Boolean).join('\n\n'); // i18n-ignore: a bullet
    }).join('\n\n'));
  }

  /** The report in the lead's own words (Cortex's on its bot); null when there is no writer or it wrote nothing. */
  private async leadWrites(projectIds: string[], facts: string, morning: boolean): Promise<string | null> {
    if (!this.d.write || !projectIds.length) return null;
    const lead = this.forProject ? this.lead() : null;
    const story = this.forProject
      ? (this.d.db.prepare('SELECT summary FROM project_lead_memory WHERE project_id = ?').get(this.scope) as { summary: string } | undefined)?.summary?.slice(0, REPORT_STORY_CHARS) ?? null
      : null;
    const prompt = leadReportPrompt({
      speaker: lead?.name ?? (this.forProject ? null : CORTEX), role: lead?.role ?? null,
      project: this.forProject ? this.projectName() : null, morning, story, facts,
      language: REPORT_LANGUAGE[this.d.notices.locale() as keyof typeof REPORT_LANGUAGE] ?? REPORT_LANGUAGE.en,
    });
    try {
      const answer = (await this.d.write(projectIds[0]!, prompt))?.trim();
      return answer ? answer.slice(0, REPORT_MAX_CHARS) : null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ outgoing

  /** Tells a piece of news the service routed to this bot; nothing while it is off or not linked. */
  tell(event: StoredEvent): void {
    if (!this.active || !this.enabled() || this.chatId() === null || !event.projectId) return;
    if (this.forProject && event.projectId !== this.scope) return;
    try {
      if (event.type === 'chat.task_updated' && event.payload.status === 'running') this.onStarted(String(event.payload.taskId));
      else if (event.type === 'chat.task_updated') this.onTask(String(event.payload.taskId), String(event.payload.status));
      else if (event.type === 'work_item.state_changed' && event.payload.to === 'done') this.onPartDone(String(event.payload.workItemId));
      else if (event.type === 'chat.message_completed') this.onReply(String(event.payload.conversationId), String(event.payload.messageId));
      else if (event.type === 'notice.posted') this.onNotice(event.payload.notice as Notice);
    } catch (error) {
      console.error('telegram: an event could not be told', error instanceof Error ? error.message : error);
    }
  }

  private onTask(taskId: string, status: string): void {
    const task = this.d.chat.tasks.get(taskId);
    if (task.dismissed || task.status !== status) return;
    const question = status === 'awaiting_unblock' && task.question?.kind === 'unblock' ? task.question : null;
    const detail = question ? this.blockedDetail(question) : null;
    const key = question ? `${status}:${unblockCardKey(question, detail, this.browserRouteForCard(task.projectId, question, detail))}` : status;
    if (this.told.get(taskId) === key) return;
    if (status === 'done') {
      this.mark(taskId, key);
      this.hold({ kind: 'done', projectId: task.projectId, taskId, conversationId: task.conversationId, title: task.title, at: now() });
      return;
    }
    const message = this.taskMessage(task);
    if (!message) return;
    this.tellOnce(taskId, key, () => this.send(message.text, { keyboard: message.keyboard, projectId: task.projectId, conversationId: task.conversationId }));
  }

  /** The first time a task's work starts: what it is and the parts it is made of, held for the report. A later start
   *  (after a stuck card) is no news. */
  private onStarted(taskId: string): void {
    const task = this.d.chat.tasks.get(taskId);
    if (task.dismissed || task.status !== 'running') return;
    const starts = this.d.db.prepare(`SELECT count(*) AS n FROM events WHERE type = 'chat.task_updated' AND project_id = ?
      AND json_extract(payload, '$.taskId') = ? AND json_extract(payload, '$.status') = 'running'`).get(task.projectId, taskId) as { n: number };
    if (starts.n > 1 || this.told.get(taskId) === 'running') return;
    this.mark(taskId, 'running');
    this.hold({ kind: 'started', projectId: task.projectId, taskId, conversationId: task.conversationId, title: task.title, at: now(), parts: this.partTitles(task.workItemIds) });
  }

  /** A part of a running task is ready: how far the whole is, held for the report. The last part's news is the finished task's own. */
  private onPartDone(workItemId: string): void {
    const task = this.d.chat.tasks.forWorkItem(workItemId);
    if (!task || task.dismissed || task.status !== 'running' || task.workItemIds.length < 2) return;
    const states = this.d.db.prepare('SELECT id, title, state FROM work_items WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(task.workItemIds)) as { id: string; title: string; state: string }[];
    const done = states.filter((item) => item.state === 'done').length;
    if (done >= states.length) return;
    const key = `part:${workItemId}`;
    if (this.told.get(`${task.id}:${key}`)) return;
    const part = states.find((item) => item.id === workItemId)?.title ?? '';
    this.mark(`${task.id}:${key}`, key);
    this.hold({ kind: 'part', projectId: task.projectId, taskId: task.id, conversationId: task.conversationId, title: task.title, at: now(), part, done, total: states.length });
  }

  /** Remembers `id` told as `key`, so a repeated event is not told again. */
  private mark(id: string, key: string): void {
    this.told.set(id, key);
    if (this.told.size > MAX_MESSAGES) this.told.delete(this.told.keys().next().value!);
  }

  /** Marks `id` told as `key` while its message is on the way, so a repeated event is not told twice; a send that
   *  failed for good puts the earlier mark back, so the next event tells it again. */
  private tellOnce(id: string, key: string, send: () => Promise<void>): void {
    const previous = this.told.get(id);
    this.told.set(id, key);
    if (this.told.size > MAX_MESSAGES) this.told.delete(this.told.keys().next().value!);
    this.track(send().catch((error: unknown) => {
      if (this.told.get(id) === key) {
        if (previous === undefined) this.told.delete(id);
        else this.told.set(id, previous);
      }
      throw error;
    }));
  }

  private partTitles(ids: string[]): string[] {
    if (!ids.length) return [];
    const rows = this.d.db.prepare('SELECT id, title FROM work_items WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { id: string; title: string }[];
    return ids.map((id) => rows.find((row) => row.id === id)?.title).filter((title): title is string => Boolean(title));
  }

  private onReply(conversationId: string, messageId: string): void {
    const message = this.d.chat.message(messageId);
    if (message.role !== 'assistant') return;
    // A conversation started here, or what the lead says about a stuck task this bot told (ChatService explainStuck).
    const tracked = (this.d.db.prepare('SELECT project_id AS projectId FROM telegram_conversations WHERE bot = ? AND conversation_id = ?').get(this.scope, conversationId)
      ?? (message.taskId && this.toldStuck(message.taskId)
        ? this.d.db.prepare('SELECT project_id AS projectId FROM telegram_messages WHERE bot = ? AND conversation_id = ? LIMIT 1').get(this.scope, conversationId) : undefined)) as { projectId: string } | undefined;
    if (!tracked) return;
    const project = this.activeProject(tracked.projectId)?.name ?? '';
    // Cortex says which project it speaks about; a project's bot has only one.
    const header = this.forProject ? '' : `${CORTEX} · ${project}\n\n`; // i18n-ignore: names only
    const body = message.status === 'done' ? message.content.trim()
      : message.status === 'failed' ? this.text(() => m.srv_telegram_reply_failed({ error: message.error ?? '' })) : '';
    if (body) this.track(this.send(`${header}${body}`, { projectId: tracked.projectId, conversationId }));
  }

  /** This bot told the task's stuck card and the task still waits on it. */
  private toldStuck(taskId: string): boolean {
    if (!this.told.get(taskId)?.startsWith('awaiting_unblock')) return false;
    try { return this.d.chat.tasks.get(taskId).status === 'awaiting_unblock'; } catch { return false; }
  }

  /** Notices that are not a Hub task's own (those come with buttons from onTask). */
  private onNotice(notice: Notice): void {
    const told = notice.type === 'golive' || notice.type === 'no_engine' || notice.type === 'security' || notice.type === 'error_task' || notice.type === 'project_review'
      || (notice.type === 'needs_you' && notice.what === 'browser');
    if (!told) return;
    const { title, subtitle, body } = this.d.notices.describe(notice);
    this.track(this.send([title, subtitle, body].filter(Boolean).join('\n')));
  }

  private taskMessage(task: ChatTask): { text: string; keyboard?: Button[][] } | null {
    const project = this.activeProject(task.projectId)?.name ?? '';
    const title = task.title;
    return this.text(() => {
      switch (task.status) {
        case 'done': return { text: m.srv_telegram_task_done({ project, title }) };
        case 'failed': return { text: [m.srv_telegram_task_failed({ project, title }), task.error].filter(Boolean).join('\n\n') };
        case 'awaiting_start': return {
          text: [m.srv_telegram_task_start({ project, title }), task.question?.kind === 'start' ? task.question.reason : null].filter(Boolean).join('\n\n'),
          keyboard: [[{ text: m.srv_telegram_button_start(), callback_data: `a:${task.id}:y` }, { text: m.srv_telegram_button_not_now(), callback_data: `a:${task.id}:n` }]],
        };
        case 'awaiting_merge': return {
          text: m.srv_telegram_task_merge({ project, title }),
          keyboard: [[{ text: m.srv_telegram_button_merge(), callback_data: `a:${task.id}:y` }, { text: m.srv_telegram_button_not_now(), callback_data: `a:${task.id}:n` }]],
        };
        case 'choosing': return {
          text: m.srv_telegram_task_choosing({ project, title }),
          keyboard: [(['auto', 'autonomous', 'approval'] as const).map((a) => ({ text: autonomyLabel(a), callback_data: `c:${task.id}:${a}` }))],
        };
        case 'awaiting_unblock': {
          const question = task.question?.kind === 'unblock' ? task.question : null;
          if (!question) return { text: m.srv_telegram_task_stuck({ project, title }) };
          const detail = this.blockedDetail(question);
          const need = stuckNeed(detail);
          const choices = this.unblockChoices(question, detail);
          const budgetUsed = question.machineReason?.kind === 'budget_used';
          const setup = !question.machineReason && need === 'setup';
          // Set up on the machine, the work goes on by itself: nothing here would help but stopping.
          const selfResumes = setup && resumesBySetup(detail);
          // A question the lead kept for the owner waits for the person's decision: nothing is stuck, nothing to try again.
          const decision = Boolean(!question.businessCheck && !question.machineReason && (question.stopReason === 'owner_decision' || question.ownerField));
          const route = this.browserRouteForCard(task.projectId, question, detail);
          const browser = routeCardText(route);
          // Every button names the card it was shown on: a press on an older card is refused, not applied to a newer one.
          const card = unblockCardKey(question, detail, route);
          const button = (text: string, value: string | number): Button => ({ text, callback_data: `u:${task.id}:${value}:${card}` });
          const itemLine = question.businessCheck
            ? m.srv_dynamic_hub_business_question()
            : question.title && question.title !== title
              ? decision ? m.hub_task_question_decision_title({ title: question.title }) : m.hub_task_question_unblock({ title: question.title })
              : null;
          const [what, todo] = this.stuckWhat(question, detail, choices.length > 0);
          const owner = question.hostReason?.kind === 'owner_decision' ? m.srv_chat_recovery_risky_choice({ kind: OWNER_REASONS[question.hostReason.reason]() }) : null;
          const options = choices.filter((c) => c.hint).map((c) => m.srv_telegram_stuck_option({ label: c.label, hint: c.hint! })).join('\n') || null;
          // An owner-gated hold says what the host keeps waiting, never a model's promise of what happens without an answer.
          const waits = question.waitingForAgentId ? m.srv_telegram_recovery_wait()
            : this.ownerGate(question) ? m.srv_telegram_recovery_waiting_owner()
            : question.ifUndecided ? m.hub_task_if_undecided({ text: question.ifUndecided }) : selfResumes ? null : m.srv_telegram_stuck_waits();
          const retried = choices.some((c) => c.choice === 'retry');
          const stop = button(m.srv_telegram_button_stop(), 's');
          const bottom: Button[] = question.businessCheck || selfResumes || question.waitingForAgentId || (decision && choices.length > 0)
            ? [stop]
            : budgetUsed
              ? [button(m.hub_task_unblock_more_runs(), 'm'), stop]
              : setup
                ? [button(m.srv_telegram_button_done(), 'r'), stop]
                : retried || !this.offerRetry(question, detail) ? [stop] : [button(m.srv_telegram_button_retry(), 'r'), stop];
          return {
            text: [...new Set([decision ? m.srv_telegram_task_decision({ project, title }) : m.srv_telegram_task_stuck({ project, title }), itemLine, what,
              browser.observation, browser.policy, owner, decision && choices.length ? m.srv_telegram_decision_todo() : browser.next ?? todo, options, waits].filter(Boolean))].join('\n\n'),
            keyboard: [...choices.map((choice, i) => [button(shortCardText(choice.label, 60), i)]), bottom],
          };
        }
        default: return null;
      }
    });
  }

  private ownerGate(question: UnblockQuestion): boolean {
    return Boolean(question.hostReason || question.ownerField || question.stopReason === 'owner_decision' || question.businessCheck);
  }

  private offerRetry(question: UnblockQuestion, detail: BlockDetail | null): boolean {
    return !this.ownerGate(question) && !question.waitingForAgentId
      && !(detail?.code === 'lead_question' && detail.class === 'owner')
      // A changed case is refreshed onto the current case before it is shown, so trying again is bound to it (as in the Hub).
      && question.machineReason?.kind !== 'budget_used'
      && !['check_unavailable', 'tests_database', 'tests_desktop_apps', 'no_engine'].includes(detail?.code ?? '');
  }

  /** The ways forward a stuck task offers as buttons before Try again / Stop, with what each does. */
  private unblockChoices(question: UnblockQuestion, detail: BlockDetail | null): Array<{ label: string; hint: string | null; choice: number | 'retry' | { instruction: string; label: string } }> {
    if (question.waitingForAgentId) return [];
    if (question.choices.length) {
      return question.choices.slice(0, 6).map((c, i) => ({
        label: question.businessCheck ? (i === 0 ? m.srv_dynamic_hub_business_yes() : m.srv_dynamic_hub_business_no()) : c.label,
        hint: question.businessCheck ? null : c.reason ?? c.cost ?? null,
        choice: i,
      }));
    }
    if (!question.workItemId || question.resumePlanning || question.machineReason || !this.offerRetry(question, detail)) {
      return [];
    }
    // A step on the machine has its own "done" button: a way that changes the task would not help.
    if (stuckNeed(detail) === 'setup') return [];
    return defaultRecoveryChoices(detail).map((c) => ({
      label: c.label,
      hint: c.hint || null,
      choice: c.instruction ? { instruction: c.instruction, label: c.label } : 'retry',
    }));
  }

  /**
   * What happened and what the person is asked to do, in their language. A coded block says it from its code, never
   * from the English the run stored; the speaker's own words (a question, its summary) are kept as they are.
   */
  private stuckWhat(question: UnblockQuestion, detail: BlockDetail | null, hasChoices: boolean): [string | null, string | null] {
    const choose = hasChoices ? m.srv_telegram_stuck_todo_choose() : null;
    if (question.machineReason) return [taskMachineReasonText(question.machineReason), choose];
    // The host's own reason for asking, from its kind: the English the card stored was written for no one in particular.
    const hosted = question.hostReason ? hostReasonText(question.hostReason) : null;
    if (hosted) return [hosted, choose];
    const spoken = question.why && (!detail || question.why !== blockReason(detail)) ? question.why : null;
    switch (detail?.code) {
      case 'no_engine': {
        const engines = detail.engines.map((e) => `${PROVIDER_LABEL[e.provider as keyof typeof PROVIDER_LABEL] ?? e.provider}: ${engineStateText(e.state)}`).join('; ');
        return [m.srv_telegram_stuck_no_cli({ engines }), cliMissing(detail) ? m.srv_telegram_stuck_todo_install() : m.srv_telegram_stuck_todo_model()];
      }
      case 'licence': return [m.srv_telegram_stuck_licence(), m.srv_telegram_stuck_todo_licence()];
      case 'missing_project_key': return [m.srv_telegram_stuck_key({ names: detail.names.join(', ') }), m.srv_telegram_stuck_todo_key()];
      case 'browser_wait_timed_out': return [m.srv_telegram_stuck_browser(), m.srv_telegram_stuck_todo_browser()];
      case 'lead_question': return [detail.question.trim(), choose];
      case 'review_decision': return [detail.questions.join('\n'), choose];
      case 'tests_database': return [m.task_block_tests_database({ command: detail.command, connection: detail.connection, database: detail.database }), choose];
      case 'tests_desktop_apps': return [m.task_block_tests_desktop_apps({ command: detail.command }), choose];
      // A host block with its own summary says what the host saw; a model-written obstacle is named as reported.
      default: return [telegramBlockText(detail) ?? spoken ?? (detail || !question.why ? m.srv_telegram_stuck_technical() : question.why), choose];
    }
  }

  private browserRouteForCard(projectId: string, question: UnblockQuestion, detail: BlockDetail | null): RouteCardContext | null {
    if (!detail || !['goal_blocked', 'tests_rounds', 'check_unavailable'].includes(detail.code)
      || question.businessCheck || question.waitingForAgentId || question.machineReason || !this.d.db.isOpen) return null;
    const binding = question.recovery;
    if (!binding?.attemptId || binding.workItemId !== question.workItemId) return null;
    // tests.finished carries the attempt ID rather than a run ID. Verify ownership and liveness at
    // the same latest run/phase/attempt selections as Orchestrator.recoveryReference.
    const current = this.d.db.prepare(`
      SELECT r.blocked_detail AS detail, json_extract(r.phases, '$[' || r.current_phase_index || ']') AS phase,
        (SELECT a.id FROM phase_attempts a
        WHERE a.run_id = r.id AND a.phase = json_extract(r.phases, '$[' || r.current_phase_index || ']')
        ORDER BY a.attempt DESC LIMIT 1) AS attemptId
      FROM runs r WHERE r.id = ? AND r.project_id = ? AND r.work_item_id = ? AND r.state = 'blocked'
        AND r.id = (SELECT latest.id FROM runs latest WHERE latest.work_item_id = r.work_item_id
          ORDER BY latest.created_at DESC, latest.rowid DESC LIMIT 1)
    `).get(binding.runId, projectId, binding.workItemId) as { detail: string | null; phase: string | null; attemptId: string | null } | undefined;
    if (current?.attemptId !== binding.attemptId || !current.detail) return null;
    const actual = JSON.parse(current.detail) as BlockDetail;
    if (!isDeepStrictEqual(actual, detail)) return null;

    // Read the latest matching host event *before* checking for failure: a newer pass must
    // invalidate a preceding failed receipt, as must a newer unfinished/retrying observation.
    const event = this.d.events.matching(projectId, 'tests.finished', 'attemptId', binding.attemptId)
      .findLast(e => e.actor === 'orchestrator' && e.payload.workItemId === binding.workItemId && e.payload.phase === current.phase);
    // Model prose never selects a browser diagnosis, even when it names a browser or timeout.
    const legacy = actual.code === 'check_unavailable' && namesBrowserSuite(actual.command.split(/\s+/));
    const currentRoute = () => ({ current: projectBrowserTestRoute(boardOptions(this.d.db, projectId).desktopApps) });
    // Legacy evidence can suggest a current configuration check, never a historical process
    // result or dispatch-time permission.
    if (!event) return legacy ? currentRoute() : null;

    const { browserTestRoute, processResult, result, passed, skipped, retrying, command } = event.payload;
    if (passed !== false || skipped !== false || retrying === true || !['failed', 'timed_out', 'not_started'].includes(String(result))) return null;
    if (!namesBrowserSuite(command)) return null;
    if ((actual.code === 'check_unavailable' && actual.reason !== result) || (actual.code === 'tests_rounds' && result !== 'failed')) return null;
    if (browserTestRoute === undefined && processResult === undefined) return currentRoute();
    if (!browserTestRoute || typeof browserTestRoute !== 'object' || !processResult || typeof processResult !== 'object') return null;
    const route = browserTestRoute as Partial<ProjectBrowserTestRoute>;
    const process = processResult as { exitCode?: unknown; timedOut?: unknown };
    if (route.kind !== 'browser_test_route' || route.requiredSuiteSubstituted !== false || typeof route.projectDesktopAppsAllowed !== 'boolean'
      || typeof process.timedOut !== 'boolean' || (result === 'timed_out') !== process.timedOut
      || !(process.exitCode === null || (typeof process.exitCode === 'number' && Number.isInteger(process.exitCode)))
      || (result === 'failed' && process.exitCode === 0) || (result === 'not_started' && process.exitCode !== null)) return null;
    return {
      ...currentRoute(),
      observed: { route: projectBrowserTestRoute(route.projectDesktopAppsAllowed), exitCode: process.exitCode, timedOut: process.timedOut },
    };
  }

  private blockedDetail(question: UnblockQuestion): BlockDetail | null {
    if (question.block) return question.block;
    if (!question.workItemId || !this.d.db.isOpen) return null;
    const row = (question.recovery?.runId
      ? this.d.db.prepare("SELECT blocked_detail AS detail FROM runs WHERE id = ? AND state = 'blocked'").get(question.recovery.runId)
      : this.d.db.prepare("SELECT blocked_detail AS detail FROM runs WHERE work_item_id = ? AND state = 'blocked' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(question.workItemId)) as { detail: string | null } | undefined;
    return row?.detail ? JSON.parse(row.detail) as BlockDetail : null;
  }

  /** To the linked chat; the last part carries the buttons, and each part remembers its conversation. */
  private async send(text: string, options: { keyboard?: Button[][]; projectId?: string; conversationId?: string; replyTo?: number } = {}): Promise<void> {
    const chatId = this.chatId();
    if (chatId === null) return;
    const ids = await this.sendTo(chatId, text, options.keyboard, options.replyTo);
    if (options.projectId && options.conversationId) {
      const insert = this.d.db.prepare('INSERT OR REPLACE INTO telegram_messages (bot, message_id, project_id, conversation_id, created_at) VALUES (?, ?, ?, ?, ?)');
      for (const id of ids) insert.run(this.scope, id, options.projectId, options.conversationId, now());
      // What the bot said last is what the person answers, a reply or not: their next message goes to that project
      // until they pick another (/projects). Cortex names the project at the head of its answer.
      if (!this.forProject && ids.length) this.setState('project', options.projectId);
      this.d.db.prepare('DELETE FROM telegram_messages WHERE bot = ? AND message_id NOT IN (SELECT message_id FROM telegram_messages WHERE bot = ? ORDER BY created_at DESC, message_id DESC LIMIT ?)').run(this.scope, this.scope, MAX_MESSAGES);
    }
  }

  private async sendTo(chatId: number, text: string, keyboard?: Button[][], replyTo?: number): Promise<number[]> {
    const parts = split(text);
    const ids: number[] = [];
    for (const [i, part] of parts.entries()) {
      const markup = keyboard?.length && i === parts.length - 1 ? { reply_markup: { inline_keyboard: keyboard } } : {};
      const reply = replyTo !== undefined && i === 0 ? { reply_parameters: { message_id: replyTo } } : {};
      const sent = await this.sendPart({ chat_id: chatId, text: part, link_preview_options: { is_disabled: true }, ...markup, ...reply });
      ids.push(sent.message_id);
    }
    return ids;
  }

  /** One sendMessage, tried again a bounded number of times while the failure may pass; the last failure is thrown. */
  private async sendPart(body: Record<string, unknown>): Promise<{ message_id: number }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.call<{ message_id: number }>('sendMessage', body);
      } catch (error) {
        const signal = this.abort?.signal;
        if (!(error instanceof TelegramApiError) || !error.passing || attempt >= SEND_TRIES || signal?.aborted) throw error;
        await sleep(error.retryAfter !== null ? Math.min(MAX_RETRY_AFTER_MS, error.retryAfter * 1000) : SEND_BACKOFF_MS * 2 ** (attempt - 1), signal);
      }
    }
  }

  private call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const token = this.token();
    if (!token) return Promise.reject(new TelegramApiError(0));
    return this.api<T>(token, method, body);
  }

  private api<T>(token: string, method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.request<T>(token, method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  }

  /** A file upload: multipart, its boundary set by fetch. */
  private upload<T>(token: string, method: string, form: FormData): Promise<T> {
    return this.request<T>(token, method, { method: 'POST', body: form });
  }

  private async request<T>(token: string, method: string, init: Parameters<TelegramFetch>[1]): Promise<T> {
    let response;
    try {
      response = await this.fetch(`${API}/bot${token}/${method}`, init);
    } catch {
      // A network error may carry the URL, and with it the token: none of it is passed on.
      throw new TelegramApiError(0);
    }
    const json = await response.json().catch(() => null) as { ok?: boolean; result?: T; parameters?: { retry_after?: unknown } } | null;
    if (!response.ok || !json?.ok) {
      const retryAfter = json?.parameters?.retry_after;
      throw new TelegramApiError(response.status || 500, typeof retryAfter === 'number' && retryAfter >= 0 ? retryAfter : null);
    }
    return json.result as T;
  }

  /** Keeps a send or an answer in flight until it ends (idle waits for it); a failure is logged, never thrown. */
  private track(work: Promise<unknown>): Promise<void> {
    const tracked: Promise<void> = work.then(() => undefined, (error: unknown) => console.error('telegram:', error instanceof Error ? error.message : error));
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
    return tracked;
  }

  // ------------------------------------------------------------ state

  private text<T>(fn: () => T): T {
    return withLocale(this.d.notices.locale(), fn);
  }

  private enabled(): boolean {
    return this.state('enabled') === '1';
  }

  private token(): string | null {
    return this.d.secrets.get(this.state('token_ref'));
  }

  private chatId(): number | null {
    const id = this.state('chat_id');
    return id === null ? null : Number(id);
  }

  /** The chosen project, or the only active one. */
  private currentProject(): string | null {
    if (this.forProject) return this.activeProject(this.scope) ? this.scope : null;
    const chosen = this.state('project');
    if (chosen && this.activeProject(chosen)) return chosen;
    const active = this.d.projects.list().filter((p) => p.status === 'active');
    return active.length === 1 ? active[0]!.id : null;
  }

  private activeProject(id: string) {
    try {
      const project = this.d.projects.get(id);
      return project.status === 'active' ? project : null;
    } catch {
      return null;
    }
  }

  private remembered(messageId: number): { projectId: string; conversationId: string } | null {
    return (this.d.db.prepare('SELECT project_id AS projectId, conversation_id AS conversationId FROM telegram_messages WHERE bot = ? AND message_id = ?').get(this.scope, messageId) as { projectId: string; conversationId: string } | undefined) ?? null;
  }

  private prefix(): string {
    return this.forProject ? `p:${this.scope}:` : '';
  }

  state(key: string): string | null {
    if (!this.d.db.isOpen) return null;
    return (this.d.db.prepare('SELECT value FROM telegram_state WHERE key = ?').get(this.prefix() + key) as { value: string } | undefined)?.value ?? null;
  }

  private setState(key: string, value: string): void {
    this.d.db.prepare('INSERT INTO telegram_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(this.prefix() + key, value, now());
  }

  private deleteState(key: string): void {
    this.d.db.prepare('DELETE FROM telegram_state WHERE key = ?').run(this.prefix() + key);
  }

  private lead(): TelegramLead | null {
    return this.forProject ? this.d.lead?.(this.scope) ?? null : null;
  }

  private projectName(): string {
    return this.activeProject(this.scope)?.name ?? '';
  }

  /** Cortex, or the project's lead by name (the project's own name when it has no lead). */
  private botName(): string {
    return this.forProject ? this.lead()?.name ?? this.projectName() : CORTEX;
  }

  private helpText(): string {
    return this.text(() => this.forProject ? m.srv_telegram_project_help({ lead: this.botName(), project: this.projectName() }) : m.srv_telegram_help());
  }

  private changed(actor: string): void {
    this.d.events.append({ projectId: this.forProject ? this.scope : null, type: 'telegram.changed', payload: { bot: this.forProject ? 'project' : 'cortex', configured: this.state('token_ref') !== null, enabled: this.enabled(), linked: this.state('chat_id') !== null }, actor });
  }
}

/**
 * Cortex's bot and the projects' own bots. Each piece of news is told once: a project's by its own
 * bot when that one is linked and on, by Cortex otherwise. Only the lock-owning server listens.
 */
export class TelegramService {
  private summaryTimer: ReturnType<typeof setInterval> | null = null;
  private readonly d: TelegramDeps;
  private readonly cortex: TelegramBot;
  private readonly projects = new Map<string, TelegramBot>();
  private readonly host: BotHost;
  private readonly unsubscribe: () => void;
  private active = false;

  constructor(deps: TelegramDeps) {
    this.d = deps;
    const host: BotHost = { takenBy: (username, scope) => this.all().some((bot) => bot.scope !== scope && bot.state('token_ref') !== null && bot.state('bot_username') === username) };
    this.cortex = new TelegramBot(deps, '', host);
    const saved = deps.db.isOpen ? deps.db.prepare("SELECT key FROM telegram_state WHERE key LIKE 'p:%:token_ref'").all() as Array<{ key: string }> : [];
    for (const { key } of saved) {
      const projectId = key.slice(2, -':token_ref'.length);
      this.projects.set(projectId, new TelegramBot(deps, projectId, host));
    }
    this.host = host;
    this.unsubscribe = deps.events.subscribe((event) => this.route(event));
  }

  // Cortex's settings (Settings › Telegram).
  view(): TelegramView { return { ...this.cortex.view(), ownBots: this.ownBots() }; }
  async update(input: TelegramInput, actor: string): Promise<TelegramView> { await this.cortex.update(input, actor); return this.view(); }
  unlink(actor: string): TelegramView { this.cortex.unlink(actor); return this.view(); }
  async test(): Promise<TelegramView> { await this.cortex.test(); return this.view(); }
  handle(update: TelegramUpdate): Promise<void> { return this.cortex.handle(update); }

  /** A project's own bot (its project menu › Telegram). */
  project(projectId: string): TelegramBot {
    const project = this.d.projects.get(projectId);
    let bot = this.projects.get(project.id);
    if (!bot) {
      bot = new TelegramBot(this.d, project.id, this.host);
      this.projects.set(project.id, bot);
      if (this.active) bot.start();
    }
    return bot;
  }

  start(): void {
    this.active = true;
    for (const bot of this.all()) bot.start();
    if (!this.summaryTimer) {
      this.summaryTimer = setInterval(() => void this.summarize().then(() => this.report())
        .catch((error: unknown) => console.error('telegram: the summary or a report failed', error instanceof Error ? error.message : error)), LOOK_MS);
      this.summaryTimer.unref?.();
    }
  }

  /** Each linked bot's daily summary, when it is due (a timer looks every few minutes while the bots listen). */
  async summarize(now = new Date()): Promise<void> {
    for (const bot of this.all()) await bot.summarize(now);
  }

  /** Each linked bot's report of the news it holds, when it is due. */
  async report(now = new Date()): Promise<void> {
    for (const bot of this.all()) await bot.report(now);
  }

  stop(): void {
    this.active = false;
    for (const bot of this.all()) bot.stop();
    if (this.summaryTimer) clearInterval(this.summaryTimer);
    this.summaryTimer = null;
  }

  close(): void {
    this.stop();
    this.unsubscribe();
  }

  /** Waits until what the bots are telling or doing now is done (tests). */
  async idle(): Promise<void> {
    const pending = () => this.all().flatMap((bot) => [...bot.pending]);
    while (pending().length) await Promise.allSettled(pending());
  }

  private all(): TelegramBot[] {
    return [this.cortex, ...this.projects.values()];
  }

  /** Projects whose news reaches the person through their own bot, not through Cortex. */
  private ownBots(): Array<{ id: string; name: string }> {
    return [...this.projects.values()].filter((bot) => bot.reachable()).flatMap((bot) => {
      try {
        const project = this.d.projects.get(bot.scope);
        return project.status === 'active' ? [{ id: project.id, name: project.name }] : [];
      } catch {
        return [];
      }
    });
  }

  private route(event: StoredEvent): void {
    if (!this.active || !event.projectId) return;
    const own = this.projects.get(event.projectId);
    if (own?.reachable()) own.tell(event);
    else this.cortex.tell(event);
  }
}

const CORTEX = 'Cortex'; // i18n-ignore: the agent's name
/** The page's portrait: a JPEG, at most this many bytes once decoded. */
const MAX_PHOTO_BYTES = 2_000_000;

/** The JPEG of a `data:image/jpeg;base64,` URL the page made; null for anything else. */
function jpegFromDataUrl(url: string | undefined): Uint8Array | null {
  const match = url ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(url) : null;
  if (!match) return null;
  const bytes = Buffer.from(match[1]!, 'base64');
  return bytes.length > 2 && bytes.length <= MAX_PHOTO_BYTES && bytes[0] === 0xff && bytes[1] === 0xd8 ? bytes : null;
}

function readCortexPhoto(): Uint8Array | null {
  try {
    return readFileSync(join(dirname(layout.brandIcon), 'cortex-telegram.jpg'));
  } catch {
    return null;
  }
}

const newCode = () => randomBytes(10).toString('hex');

function autonomyLabel(autonomy: 'auto' | 'autonomous' | 'approval'): string {
  return autonomy === 'autonomous' ? m.hub_autonomy_autonomous_label() : autonomy === 'approval' ? m.hub_autonomy_approval_label() : m.hub_autonomy_auto_label();
}

function errorText(error: unknown): string {
  return error instanceof DomainError || error instanceof Error ? error.message : String(error);
}

/** Telegram's message limit, cut at code points (an emoji is never split). */
function split(text: string): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < chars.length; i += CHUNK) parts.push(chars.slice(i, i + CHUNK).join(''));
  return parts.length ? parts : [''];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}


/** Why a CLI could not run, in the person's language (engines.ts EngineBlock and the error classes a run moves on after). */
function engineStateText(state: string): string {
  switch (state) {
    case 'not_installed': return m.task_block_engine_not_installed();
    case 'signed_out': return m.task_block_engine_signed_out();
    case 'auth': return m.task_block_engine_auth();
    case 'check_failed': return m.task_block_engine_check_failed();
    case 'held': return m.task_block_engine_held();
    case 'paused': return m.task_block_engine_paused();
    case 'degraded': return m.task_block_engine_degraded();
    case 'model_unsupported': return m.task_block_engine_model_unsupported();
    default: return verbatim(state.replace(/_/g, ' '));
  }
}

/**
 * The lead's report to the person (model input, English): a project manager's short word on how the work goes,
 * only from the facts, in the person's language. Decisions reach the person in their own messages with buttons.
 */
function leadReportPrompt(input: { speaker: string | null; role: string | null; project: string | null; morning: boolean; story: string | null; facts: string; language: string }): string {
  const who = input.project
    ? `${input.speaker ? `You are ${input.speaker}${input.role ? `, ${input.role}` : ''}, and` : 'You are'} the project lead of ${JSON.stringify(input.project)}.`
    : `You are ${input.speaker ?? CORTEX}, who looks after all of the person's projects with their teams.`;
  return [
    who,
    "Write a short Telegram message to the project's owner on how the work goes, the way a good project manager reports to the client. They are not a developer.",
    input.morning
      ? 'It is the morning update: what got done since the last one, what the team works on now and what waits for them.'
      : 'It tells what happened since your last message.',
    `Write in ${input.language}.`,
    'Rules:',
    '- Plain words: no jargon, file names, code, ids or internal step names.',
    '- Plain text for Telegram: no Markdown, headings or asterisks; short lines that start with "• " are fine.',
    '- At most about 120 words. Lead with what is finished and what it means for them, then what is underway.',
    '- You may add one short, light remark: a small interesting detail taken only from the facts (how quickly something went, how far a bigger piece is). If none fits, leave it out.',
    '- Never invent what the facts do not say: no features, numbers, dates, plans or promises.',
    '- Ask nothing and offer no choices: whatever needs their decision reaches them in a separate message with buttons.',
    '- Answer with the message text only.',
    ...(input.story ? ['', 'Background on the project, only so you understand it (not news, do not retell it):', data('PROJECT STORY', input.story)] : []),
    '',
    data('FACTS', input.facts),
  ].join('\n');
}
