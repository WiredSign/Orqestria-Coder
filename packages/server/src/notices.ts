/**
 * Tells the person when an agent's work parks because every CLI of the agent is out of quota, when
 * it continues, and when no CLI can run the agent at all (spec goal 4): in Orqestria (a
 * `notice.posted` event, which the app shows as a toast and keeps in the bell's inbox,
 * noticeInbox.ts) and, on a Mac, in the Notification Center (macNotifier.ts), in the language of
 * the page the person last opened.
 *
 * One notice when a subject parks and one when it continues, never one per retry, engine or poll:
 * a park of a subject that is already parked is not told again, and a subject that parks again
 * within two minutes of continuing (it found its CLI held once more) stays quiet. A continue is told
 * only when the park it ends was told, so a run whose CLI is held again and again is told once that
 * it waits and once that it continues, not on every cycle. A person who resumes a waiting run ends
 * its wait without a notice (waitEnded). The marks live in memory: after a restart the runtime
 * marks every run and reply that still waits as parked and told (parkedBefore), so the release that
 * lets it go on is told once and a park that repeats it is not told again. A failure to notify never
 * reaches the run or the reply.
 */
import { baseLocale, isLocale, m, type Locale } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { WaitingProvider } from './blockReasons.ts';
import { savepoint, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { withLocale } from './locale.ts';
import type { MacNoticeRoute, MacNotifier } from './macNotifier.ts';
import { NoticeInbox } from './noticeInbox.ts';
import type { SettingsStore } from './settings.ts';
import { nameList, providerLabel } from './workflow/steps.ts';

/** What a notice is about: a run of a work item, or a reply in the Agent Hub (the conversation stands in for the task). */
export type NoticeSubject =
  | { kind: 'security'; projectId: string; findingId: string; title: string }
  | { kind: 'error_task'; projectId: string; workItemId: string; title: string }
  /** A run of a work item; workItemId: the task a click opens. */
  | { kind: 'run'; projectId: string; runId: string; workItemId: string; title: string }
  | { kind: 'chat'; projectId: string; conversationId: string; messageId: string }
  | { kind: 'moodboard'; projectId: string; jobId: string; title: string }
  /** A publish of the project (go-live): its run, when there is one; title: the project's name. */
  | { kind: 'publish'; projectId: string; title: string; runId: string | null }
  /** An agent CLI (cliUpdate/service.ts): no project's; title: the CLI's product name. */
  | { kind: 'cli'; projectId: null; provider: ProviderId; title: string }
  /** The machine's free space (diskWatch.ts): no project's. */
  | { kind: 'disk'; projectId: null; title: string }
  /** A known limit of the project's environment (learning/knownLimits.ts); documentId: the Knowledge document that lists it; title: the project's name. */
  | { kind: 'limit'; projectId: string; limitId: string; documentId: string; title: string }
  /** A review of the whole project (projectReview/service.ts); title: the project's name. */
  | { kind: 'project_review'; projectId: string; reviewId: string; title: string };

export type Notice =
  | { type: 'security'; advisoryId: string; packageName: string; subject: Extract<NoticeSubject, { kind: 'security' }> }
  | { type: 'error_task'; ticket: string; subject: Extract<NoticeSubject, { kind: 'error_task' }> }
  | { type: 'parked'; agent: string; subject: NoticeSubject; providers: WaitingProvider[] }
  | { type: 'resumed'; agent: string; subject: NoticeSubject }
  | { type: 'no_engine'; agent: string; subject: NoticeSubject; engines: Array<{ provider: string; state: string }> }
  /** An agent ran on `ranOn` because `provider` needs a sign-in: nothing waits, the person may sign in when they can. */
  | { type: 'sign_in'; agent: string; provider: ProviderId; ranOn: ProviderId; subject: NoticeSubject }
  /**
   * An Agent Hub task waits for the person: a stuck work item, or the start or merge to approve. title: the work's own.
   * 'browser': an agent handed its browser tab to the person; title: the agent's reason.
   */
  | { type: 'needs_you'; what: 'stuck' | 'start' | 'merge' | 'browser'; agent: string; title: string; subject: NoticeSubject }
  /** Merged work went live, waits for the person to publish it, or its publish failed (golive/service.ts). title: the project's name. */
  | { type: 'golive'; what: 'published' | 'waiting' | 'failed'; title: string; url: string | null; subject: NoticeSubject }
  | { type: 'moodboard'; what: 'completed' | 'failed' | 'stale'; kind: 'search' | 'distill'; count: number; requestedCount: number; title: string; subject: Extract<NoticeSubject, { kind: 'moodboard' }> }
  /**
   * A CLI version was put back because it broke a call, a version Orqestria did not install fails the check, or a
   * failing version was kept because the old one failed too (cliUpdate/service.ts). missing: the flags, features
   * or methods it lacks, machine text.
   */
  | { type: 'cli'; what: 'rolled_back' | 'broken_elsewhere' | 'went_forward'; version: string; missing: string[]; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  /** Free space stayed short after Orqestria removed what it safely could (diskWatch.ts): freeGb whole gigabytes left. */
  | { type: 'disk'; freeGb: number; subject: Extract<NoticeSubject, { kind: 'disk' }> }
  /** A CLI's saved login ends for good soon and needs a sign-in in the browser (signInWatch.ts). */
  | { type: 'sign_in_ending'; provider: ProviderId; endsAt: string; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  /** A model family the CLI no longer offers runs on the one that took over (modelSuccessors.ts); from, to: their names. */
  | { type: 'model_successor'; from: string; to: string; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  /**
   * Reviews keep meeting a limit of the project's environment, or cannot reach something they need
   * (learning/knownLimits.ts tells each limit once). text: the reviewer's sentence; runs: the runs it came up in.
   */
  | { type: 'known_limit'; text: string; subject: Extract<NoticeSubject, { kind: 'limit' }> }
  /** The project lead's review found new problems that block the goal, or has questions only the person can answer. */
  | { type: 'project_review'; blocking: number; asks: number; subject: Extract<NoticeSubject, { kind: 'project_review' }> };

/** A park this soon after a continue is the same wait going on (the CLI was held again). */
const QUIET_AFTER_RESUME_MS = 2 * 60_000;
/** Subjects remembered; the oldest go first. */
const MAX_MARKS = 1000;

/** A subject's last notice and when; a park also says whether it was told. */
type Mark = { type: 'parked'; told: boolean; at: number } | { type: 'resumed' | 'no_engine'; at: number };

const subjectKey = (subject: NoticeSubject) => (subject.kind === 'security' ? `security:${subject.findingId}` : subject.kind === 'error_task' ? `error_task:${subject.workItemId}` : subject.kind === 'run' ? `run:${subject.runId}` : subject.kind === 'chat' ? `chat:${subject.messageId}` : subject.kind === 'moodboard' ? `moodboard:${subject.jobId}` : subject.kind === 'cli' ? `cli:${subject.provider}` : subject.kind === 'disk' ? 'disk' : subject.kind === 'project_review' ? `project_review:${subject.reviewId}` : subject.kind === 'limit' ? `limit:${subject.projectId}:${subject.limitId}` : `publish:${subject.projectId}:${subject.runId ?? ''}`);
/** Waits that are not told: a task's question, and what go-live did, are news every time. */
type MarkedNotice = Exclude<Notice, { type: 'needs_you' | 'golive' | 'moodboard' | 'security' | 'error_task' | 'sign_in' | 'cli' | 'known_limit' | 'sign_in_ending' | 'project_review' | 'model_successor' }>;
/** A CLI's sign-in is told at most once in this time, whichever agent, project or run met it signed out. */
const SIGN_IN_QUIET_MS = 24 * 60 * 60_000;
/** The engine states a sign-in ends (engines.ts): signed out, or a sign-in the CLI refused during a run. */
const NEEDS_SIGN_IN: ReadonlySet<string> = new Set(['signed_out', 'auth']);

/** The earliest time a CLI the notice waits for comes back; null when none reported one. */
function earliest(providers: WaitingProvider[]): string | null {
  return providers.map((p) => p.until).filter((t): t is string => Boolean(t) && Number.isFinite(Date.parse(t!))).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

/** CLIs by their product names, each once, as a list in the current language. */
const cliList = (providers: string[]) => nameList([...new Set(providers.map(providerLabel))]);

export class NoticeService {
  private readonly d: { db: Db; events: EventStore; settings: SettingsStore; mac: MacNotifier | null; now?: () => number };
  private readonly marks = new Map<string, Mark>();
  private failureLogged = false;
  /** The notification center: every notice told, and whether the person read it. */
  readonly inbox: NoticeInbox;

  constructor(deps: { db: Db; events: EventStore; settings: SettingsStore; mac: MacNotifier | null; now?: () => number }) {
    this.d = deps;
    this.inbox = new NoticeInbox(deps.db);
  }

  /** Tells the person, unless it was told already (see the top of this file). Never throws. */
  notify(notice: Notice): void {
    try {
      if (!this.due(notice)) return;
      // The event and the inbox's unread copy go in together, or neither does.
      savepoint(this.d.db, () => this.inbox.keep(this.d.events.append({ projectId: notice.subject.projectId, type: 'notice.posted', payload: { notice,
        ...(notice.type === 'moodboard' ? { moodboardJobId: notice.subject.jobId } : {}),
        ...(notice.type === 'sign_in' ? { signInProvider: notice.provider, signInAt: (this.d.now ?? Date.now)() } : {}),
        ...(notice.type === 'sign_in_ending' ? { signInEnds: `${notice.provider}:${notice.endsAt}` } : {}),
        ...(notice.type === 'security' || notice.type === 'error_task' ? { noticeKey: subjectKey(notice.subject) } : {}) }, actor: 'system' })));
      if (this.d.mac && this.d.settings.get('notices.mac')) {
        const mac = this.d.mac;
        const text = withLocale(this.locale(), () => this.render(notice));
        void mac.post(text).then((route) => {
          if (!route) this.failed(new Error('neither the Orqestria app nor osascript posted the notice'));
        }, (error: unknown) => this.failed(error));
      }
    } catch (error) {
      this.failed(error);
    }
  }

  /**
   * The agent ran on `ranOn` after passing over its engines in `skipped`: each CLI among them that needs a sign-in is told
   * as worth signing in to (goal execution design §2.4, step 4), at most once a day per CLI. Never throws.
   */
  signInsOf(agent: string, skipped: ReadonlyArray<{ provider: ProviderId; state: string }>, ranOn: ProviderId, subject: NoticeSubject): void {
    for (const provider of new Set(skipped.filter((engine) => NEEDS_SIGN_IN.has(engine.state) && engine.provider !== ranOn).map((engine) => engine.provider))) {
      this.notify({ type: 'sign_in', agent, provider, ranOn, subject });
    }
  }

  /**
   * The subject's wait ended without a notice (a person resumed the run): its park is over, and a
   * park right after it is the same wait. Nothing for a subject that was not waiting.
   */
  waitEnded(subject: NoticeSubject): void {
    const key = subjectKey(subject);
    if (this.marks.get(key)?.type === 'parked') this.remember(key, { type: 'resumed', at: (this.d.now ?? Date.now)() });
  }

  /**
   * The subject was waiting when the runtime stopped, and its park was told then (the marks did not
   * survive the restart): its continue is told once, and a park that repeats it is not told again.
   * Nothing for a subject this runtime already knows.
   */
  parkedBefore(subject: NoticeSubject): void {
    const key = subjectKey(subject);
    if (!this.marks.has(key)) this.remember(key, { type: 'parked', told: true, at: (this.d.now ?? Date.now)() });
  }

  /** The page that follows the events speaks this language: the Mac notices follow it. */
  rememberLocale(locale: Locale): void {
    try {
      // Compared with what was saved, not the default: the Mac app waits for English to be said too.
      if (this.d.settings.saved('notices.locale') !== locale) this.d.settings.update({ 'notices.locale': locale }, 'system');
    } catch (error) {
      this.failed(error);
    }
  }

  /** Sends a test notice to the Notification Center (System page), in the language of the page that asked. */
  async test(): Promise<MacNoticeRoute | 'off' | 'unsupported'> {
    if (!this.d.mac) return 'unsupported';
    if (!this.d.settings.get('notices.mac')) return 'off';
    const route = await this.d.mac.post({ title: m.srv_core_notice_test_title(), body: m.srv_core_notice_test_body() });
    if (!route) throw new DomainError('internal_error', m.srv_core_notice_failed());
    return route;
  }

  /** Has macOS ask whether Orqestria (or, without its app, Script Editor) may notify. */
  async allow(): Promise<MacNoticeRoute | 'unsupported'> {
    if (!this.d.mac) return 'unsupported';
    const route = await this.d.mac.allow();
    if (!route) throw new DomainError('internal_error', m.srv_core_notice_allow_failed());
    return route;
  }

  async openSettings(): Promise<void> {
    await this.d.mac?.openSettings();
  }

  /** Whether the notice is news for its subject; remembers it either way. */
  private due(notice: Notice): boolean {
    // The durable event is also the receipt: a recovered job must not notify twice.
    if (notice.type === 'security' || notice.type === 'error_task') return this.d.events.matching(notice.subject.projectId, 'notice.posted', 'noticeKey', subjectKey(notice.subject)).length === 0;
    if (notice.type === 'moodboard') return this.d.events.matching(notice.subject.projectId, 'notice.posted', 'moodboardJobId', notice.subject.jobId).length === 0;
    // The CLI updater tells each outcome once itself.
    // The known limits tell each limit once themselves (learning/knownLimits.ts).
    if (notice.type === 'needs_you' || notice.type === 'golive' || notice.type === 'cli' || notice.type === 'model_successor' || notice.type === 'disk' || notice.type === 'known_limit' || notice.type === 'project_review') return true;
    // One notice per login end: a restart or a later look does not tell it again.
    if (notice.type === 'sign_in_ending') return !this.d.db.prepare("SELECT 1 FROM events WHERE type = 'notice.posted' AND json_extract(payload, '$.signInEnds') = ? LIMIT 1")
      .get(`${notice.provider}:${notice.endsAt}`);
    if (notice.type === 'sign_in') return !this.d.db.prepare("SELECT 1 FROM events WHERE type = 'notice.posted' AND json_extract(payload, '$.signInProvider') = ? AND json_extract(payload, '$.signInAt') > ? LIMIT 1")
      .get(notice.provider, (this.d.now ?? Date.now)() - SIGN_IN_QUIET_MS);
    return this.dueWait(notice);
  }

  private dueWait(notice: MarkedNotice): boolean {
    const key = subjectKey(notice.subject);
    const last = this.marks.get(key);
    const at = (this.d.now ?? Date.now)();
    if (notice.type === 'resumed') {
      // Remembered even when not told: a park right after it is the same wait.
      this.remember(key, { type: 'resumed', at });
      return last?.type === 'parked' && last.told;
    }
    if (last?.type === 'parked') return false;
    if (notice.type === 'no_engine') {
      this.remember(key, { type: 'no_engine', at });
      return true;
    }
    const told = !(last?.type === 'resumed' && at - last.at < QUIET_AFTER_RESUME_MS);
    this.remember(key, { type: 'parked', told, at });
    return told;
  }

  /** The subject's latest mark, newest last; the oldest subject goes when there are too many. */
  private remember(key: string, mark: Mark): void {
    this.marks.delete(key);
    if (this.marks.size >= MAX_MARKS) this.marks.delete(this.marks.keys().next().value!);
    this.marks.set(key, mark);
  }

  /** The language of the page the person last opened (the Mac app's menus follow it too). */
  locale(): Locale {
    return this.savedLocale() ?? baseLocale;
  }

  /** That language, or null before any page said which one it shows (the Mac app then keeps the Mac's). */
  savedLocale(): Locale | null {
    const stored = this.d.settings.saved('notices.locale');
    return isLocale(stored) ? stored : null;
  }

  /** The notice as the Mac shows it, in the language of the page the person last opened (Telegram tells it too). */
  describe(notice: Notice): { title: string; subtitle?: string; body: string } {
    return withLocale(this.locale(), () => this.render(notice));
  }

  /** The Mac notice in the current language: who, what about (the task, or the Agent Hub), which CLIs and when. */
  private render(notice: Notice): { title: string; subtitle?: string; body: string } {
    if (notice.type === 'security') return { title: m.srv_core_notice_security_title(), body: m.srv_core_notice_security_body({ project: notice.subject.title, packageName: notice.packageName, advisoryId: notice.advisoryId }) };
    if (notice.type === 'error_task') return { title: m.srv_core_notice_error_task_title(), body: m.srv_core_notice_error_task_body({ project: notice.subject.title, ticket: notice.ticket }) };
    if (notice.type === 'golive') return renderGoLive(notice);
    if (notice.type === 'moodboard') return renderMoodboard(notice, this.locale());
    if (notice.type === 'cli') return renderCli(notice);
    if (notice.type === 'model_successor') return { title: m.srv_core_notice_model_successor_title({ cli: notice.subject.title }), body: m.srv_core_notice_model_successor_body({ cli: notice.subject.title, from: notice.from, to: notice.to }) };
    if (notice.type === 'sign_in_ending') {
      const cli = providerLabel(notice.provider);
      const when = new Intl.DateTimeFormat(this.locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(notice.endsAt));
      return { title: m.srv_core_notice_sign_in_ending_title({ cli }), body: m.srv_core_notice_sign_in_ending_body({ cli, when }) };
    }
    if (notice.type === 'disk') return { title: m.srv_core_notice_disk_title(), body: m.srv_core_notice_disk_body({ free: new Intl.NumberFormat(this.locale()).format(notice.freeGb) }) };
    if (notice.type === 'known_limit') return { title: m.srv_core_notice_limit_title(), body: m.srv_core_notice_limit_access_body({ project: notice.subject.title, text: notice.text }) };
    if (notice.type === 'project_review') return { title: m.srv_project_review_notice_title({ project: notice.subject.title }), body: [notice.blocking ? m.srv_project_review_notice_blocking({ count: notice.blocking }) : '', notice.asks ? m.srv_project_review_notice_asks({ count: notice.asks }) : ''].filter(Boolean).join(' ') };
    const { agent, subject } = notice;
    const where = subject.kind === 'chat' ? m.srv_core_notice_where_chat() : subject.title;
    switch (notice.type) {
      case 'parked': {
        const quota = notice.providers.filter(p => !p.paused && !p.checkFailed);
        const clis = cliList(quota.map((p) => p.provider));
        const until = earliest(quota);
        const time = until ? new Intl.DateTimeFormat(this.locale(), { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }).format(new Date(until)) : null;
        const reasons = notice.providers.flatMap(p => p.paused ? [m.task_block_provider_paused({ provider: providerLabel(p.provider) })]
          : p.checkFailed ? [m.task_block_provider_check_waiting({ provider: providerLabel(p.provider) })] : []);
        if (quota.length) reasons.push(time ? m.srv_core_notice_parked_body({ clis, agent, time }) : m.srv_core_notice_parked_body_later({ clis, agent }));
        return {
          title: m.srv_core_notice_parked_title({ agent }),
          subtitle: where,
          body: reasons.join(' '),
        };
      }
      case 'resumed':
        return { title: m.srv_core_notice_resumed_title({ agent }), body: m.srv_core_notice_resumed_body({ where }) };
      case 'sign_in': {
        const cli = providerLabel(notice.provider);
        return { title: m.srv_core_notice_sign_in_title({ cli }), body: m.srv_core_notice_sign_in_body({ agent, cli, ranOn: providerLabel(notice.ranOn) }) };
      }
      case 'needs_you': {
        const body = notice.what === 'stuck' ? m.srv_core_notice_stuck_body({ title: notice.title })
          : notice.what === 'start' ? m.srv_core_notice_start_body({ title: notice.title })
          : notice.what === 'browser' ? m.srv_core_notice_browser_body({ title: notice.title })
          : m.srv_core_notice_merge_body({ title: notice.title });
        return { title: m.srv_core_notice_needs_you_title({ agent }), subtitle: where, body };
      }
      case 'no_engine': {
        // A CLI that refused the model is there and signed in: it is not told as missing.
        const refused = notice.engines.filter((e) => e.state === 'model_unsupported').map((e) => e.provider);
        const missing = notice.engines.filter((e) => e.state !== 'model_unsupported').map((e) => e.provider);
        const body = !refused.length ? m.srv_core_notice_no_engine_body({ clis: cliList(missing) })
          : !missing.length ? m.srv_core_notice_no_engine_refused_body({ clis: cliList(refused) })
          : m.srv_core_notice_no_engine_mixed_body({ refused: cliList(refused), missing: cliList(missing) });
        return { title: m.srv_core_notice_no_engine_title({ agent }), subtitle: where, body };
      }
    }
  }

  /** Notifying failed: the run goes on; the log says so once, not for every notice. */
  private failed(error: unknown): void {
    if (this.failureLogged) return;
    this.failureLogged = true;
    console.error('notices: a notice could not be sent', error);
  }
}

function renderMoodboard(notice: Extract<Notice, { type: 'moodboard' }>, locale: Locale): { title: string; body: string } {
  const project = notice.title;
  if (notice.what === 'stale') return { title: m.srv_moodboard_notice_stale_title(), body: m.srv_moodboard_notice_stale({ project }) };
  if (notice.what === 'failed') return { title: m.srv_moodboard_notice_failed_title(), body: notice.kind === 'search'
    ? m.srv_moodboard_notice_search_failed({ project }) : m.srv_moodboard_notice_distill_failed({ project }) };
  if (notice.kind === 'distill') return { title: m.srv_moodboard_notice_distill_title(), body: m.srv_moodboard_notice_distill_completed({ project }) };
  const numbers = new Intl.NumberFormat(locale);
  const count = numbers.format(notice.count), requestedCount = numbers.format(notice.requestedCount);
  return { title: m.srv_moodboard_notice_search_title(), body: notice.count < notice.requestedCount
    ? m.srv_moodboard_notice_search_partial({ project, count, requestedCount }) : m.srv_moodboard_notice_search_completed({ project, count }) };
}

/** What the CLI updater did or found; the missing items, machine text, close the body. */
function renderCli(notice: Extract<Notice, { type: 'cli' }>): { title: string; body: string } {
  const cli = notice.subject.title;
  const { version } = notice;
  const missing = notice.missing.length ? ` ${m.srv_core_notice_cli_missing({ items: notice.missing.join(', ') })}` : ''; // i18n-ignore: joins translated text
  switch (notice.what) {
    case 'rolled_back':
      return { title: m.srv_core_notice_cli_rolled_back_title({ cli }), body: `${m.srv_core_notice_cli_rolled_back_body({ cli, version })}${missing}` };
    case 'broken_elsewhere':
      return { title: m.srv_core_notice_cli_broken_title({ cli }), body: `${m.srv_core_notice_cli_broken_body({ cli, version })}${missing}` };
    case 'went_forward':
      return { title: m.srv_core_notice_cli_went_forward_title({ cli }), body: `${m.srv_core_notice_cli_went_forward_body({ cli, version })}${missing}` };
  }
}

/** What go-live did, for the Notification Center: the project's name leads the body. */
function renderGoLive(notice: Extract<Notice, { type: 'golive' }>): { title: string; body: string } {
  const project = notice.title;
  switch (notice.what) {
    case 'published':
      return {
        title: m.srv_core_notice_golive_published_title(),
        body: notice.url ? m.srv_core_notice_golive_published_body({ project, url: notice.url }) : m.srv_core_notice_golive_published_body_no_url({ project }),
      };
    case 'waiting':
      return { title: m.srv_core_notice_golive_waiting_title(), body: m.srv_core_notice_golive_waiting_body({ project }) };
    case 'failed':
      return { title: m.srv_core_notice_golive_failed_title(), body: m.srv_core_notice_golive_failed_body({ project }) };
  }
}
