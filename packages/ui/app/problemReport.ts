/**
 * Noticing that something went wrong, for Report a Problem (packages/mac/src/problemReport.ts). The
 * page does not judge each message on its own: it watches the few places every failure passes —
 * a request the runtime could not answer, an error the page did not catch, an engine whose sign-in
 * check failed — and tells the desktop app's shell, which keeps the last twenty for the report.
 * A small notice then offers the report; the shell's own window shows what will be sent and sends it.
 *
 * The same problem is offered once in ten minutes; in a browser, where nothing can send a report,
 * nothing shows. While the person lets errors be reported automatically (packages/mac/src/errorReports.ts),
 * the shell has already sent the problem, so the notice does not ask again; Report a Problem stays in the menus.
 */
import { m } from '@orqestria/i18n';
import type { ApiError, ChatMessage, ProviderHealth, ReplyFailure } from '../src/client/api';
import { h, icon } from '../src/dom';

/** What the desktop app's shell offers for problems (packages/mac/src/preload.ts). */
export interface ProblemBridge {
  recordProblem?(problem: { code: string; message: string }): void;
  reportProblem?(): void;
}

/**
 * Reply failures that are Orqestria's or a CLI's to fix, not the person's: a sign-in, a quota or a
 * rate limit the person sees and acts on is not reported.
 */
const REPORTED_REPLY_FAILURES = new Set(['unknown', 'invalid_output', 'isolation_unavailable', 'check_failed', 'network']);

/** A failure's kind, cause and exit code, as a report's first line lists them. */
const failureWords = (failure: ReplyFailure): string[] => failure.kind !== 'unknown' ? [failure.kind]
  : [failure.kind, failure.cause, failure.exitCode === null ? undefined : `exit ${failure.exitCode}`].filter((word): word is string => Boolean(word)); // i18n-ignore: the report

const cliSaid = (failure: ReplyFailure): string => failure.kind === 'unknown' && failure.detail ? `The CLI said: ${failure.detail}` : ''; // i18n-ignore: the report

/** Codes a runtime answers when it, not the person's input, failed. */
const FAILURE_CODES = new Set(['internal_error', 'git_error', 'runtime_unreachable']);
const AGAIN_AFTER_MS = 10 * 60_000;

/** A failure of the runtime itself: not an answer to what the person typed (400–499). */
export function unexpectedFailure(error: ApiError): boolean {
  return FAILURE_CODES.has(error.code) || error.status === 0 || error.status >= 500;
}

/** A route without the ids in it, which say which project or task, not what failed. */
function routeOf(path: string): string {
  return path.split('?')[0]!.split('/').map((part) => (/\d/.test(part) || part.length > 24 ? ':id' : part)).join('/');
}

export class ProblemWatch {
  readonly el: HTMLElement;
  private readonly bridge: ProblemBridge | undefined;
  private readonly now: () => number;
  /** Whether problems go to the developers on their own; unknown or failing reads as no, so the notice shows. */
  private readonly autoReported: (() => Promise<boolean>) | undefined;
  /** When each problem was last told; a repeat within ten minutes is not told again. */
  private readonly seen = new Map<string, number>();

  /** Where replies run (runtime version, its operating system, the CLIs' versions), one line for a report. */
  private readonly environment: (() => Promise<string>) | undefined;
  /** The failed replies already told. */
  private readonly toldReplies = new Set<string>();
  /** The problems the notice is up for; one that passed again (a sign-in check) leaves, and the last to leave takes it down. */
  private readonly showing = new Set<string>();

  constructor(o: { bridge: ProblemBridge | undefined; target: Window; now?: () => number; autoReported?: () => Promise<boolean>; environment?: () => Promise<string> }) {
    this.bridge = o.bridge?.recordProblem && o.bridge.reportProblem ? o.bridge : undefined;
    this.now = o.now ?? (() => Date.now());
    this.environment = o.environment;
    this.autoReported = o.autoReported;
    const report = h('button', { type: 'button', class: 'problem-notice__report' }, m.shell_problem_report());
    const dismiss = h('button', { type: 'button', class: 'problem-notice__dismiss', 'aria-label': m.shell_problem_dismiss(), title: m.shell_problem_dismiss() }, icon('bx-x'));
    this.el = h('div', { class: 'problem-notice', role: 'status', hidden: true },
      icon('bx-error-circle'), h('span', { class: 'problem-notice__text' }, m.shell_problem_noticed()), report, dismiss);
    report.addEventListener('click', () => {
      this.el.hidden = true;
      this.showing.clear();
      this.bridge?.reportProblem?.();
    });
    dismiss.addEventListener('click', () => { this.el.hidden = true; this.showing.clear(); });
    if (!this.bridge) return;
    o.target.addEventListener('error', (event) => {
      const error = (event as ErrorEvent).error as unknown;
      // Not a failure: the browser only says that some size changes arrive on the next frame, and gives no error object.
      if (!error && String((event as ErrorEvent).message ?? '').startsWith('ResizeObserver loop')) return; // keyword-ok: the browser's own message, machine text // i18n-ignore
      this.notice(error instanceof Error ? error.name : 'Error', error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String((event as ErrorEvent).message ?? '')); // i18n-ignore: the report
    });
    o.target.addEventListener('unhandledrejection', (event) => {
      const reason = (event as PromiseRejectionEvent).reason as unknown;
      // A failed request is told by apiFailure, with its route; an expected one is no problem.
      if (reason && typeof reason === 'object' && 'status' in reason && 'code' in reason) return;
      this.notice(reason instanceof Error ? reason.name : 'unhandled_rejection', reason instanceof Error ? `${reason.message}\n${reason.stack ?? ''}` : String(reason)); // i18n-ignore: the report
    });
  }

  /** A request the runtime failed (OrqestriaClient.onFailure). */
  apiFailure(error: ApiError, method: string, path: string): void {
    const said = error.details as { cli?: string; failure?: ReplyFailure } | null | undefined;
    // A request that answers why a CLI could not reply (a project start turn) is told like a failed reply.
    if (said?.cli && said.failure) {
      if (!REPORTED_REPLY_FAILURES.has(said.failure.kind)) return;
      const lines = [`${method} ${routeOf(path)} · ${[said.cli, ...failureWords(said.failure)].join(' · ')}`, cliSaid(said.failure)].filter(Boolean); // i18n-ignore: the report
      // The CLI's name is a label ("Codex CLI"); the code is machine text, or the report keeps only "unknown".
      this.notice(['reply_failed', said.cli.toLowerCase().replace(/[^a-z0-9]+/g, '_'), said.failure.kind].join(':'), lines.join('\n')); // keyword-ok: machine text
      return;
    }
    if (!unexpectedFailure(error)) return;
    this.notice(error.code, `${method} ${routeOf(path)} ${error.status}: ${error.message}`); // i18n-ignore: the report
  }

  /** The engines' sign-in checks (OrqestriaClient.onProviderHealth): a check that failed is a problem. */
  providerHealth(list: ProviderHealth[]): void {
    for (const health of list) {
      if (health.auth.state !== 'error' && this.showing.delete(`engine_check_failed:${health.provider}`) && !this.showing.size) this.el.hidden = true;
      if (!health.installed || health.auth.state !== 'error') continue;
      const said = health.errorDetail ? `\nThe CLI said: ${health.errorDetail}` : ''; // i18n-ignore: the report
      this.notice(`engine_check_failed:${health.provider}`, `${health.error ?? health.provider}${said}`);
    }
  }

  /**
   * Chat replies as the page reads them (OrqestriaClient.onChatMessages): one that failed in the last
   * ten minutes for a reason that is not the person's is a problem, told once, with its CLI, model,
   * effort, the CLI's own words and the environment it ran in.
   */
  async replies(messages: ChatMessage[]): Promise<void> {
    if (!this.bridge) return;
    for (const message of messages) {
      const failure = message.failure;
      if (message.status !== 'failed' || !failure || !REPORTED_REPLY_FAILURES.has(failure.kind) || this.toldReplies.has(message.id)) continue;
      const at = message.completedAt ? Date.parse(message.completedAt) : NaN;
      if (!(this.now() - at < AGAIN_AFTER_MS)) continue;
      this.toldReplies.add(message.id);
      const unknown = failure.kind === 'unknown' ? failure : null;
      const head = [message.provider ?? 'cli', message.model, message.effort, ...failureWords(failure)].filter(Boolean).join(' · '); // i18n-ignore: the report
      const environment = this.environment ? await this.environment().catch(() => '') : '';
      const lines = [head, cliSaid(failure), environment].filter(Boolean); // i18n-ignore: the report
      this.notice(['reply_failed', message.provider ?? 'cli', failure.kind, unknown?.cause].filter(Boolean).join(':'), lines.join('\n'));
    }
  }

  private notice(code: string, message: string): void {
    if (!this.bridge) return;
    const key = `${code}\n${message.split('\n')[0]}`;
    const last = this.seen.get(key);
    if (last !== undefined && this.now() - last < AGAIN_AFTER_MS) return;
    this.seen.set(key, this.now());
    this.bridge.recordProblem?.({ code, message });
    this.showing.add(code);
    if (!this.autoReported) {
      this.el.hidden = false;
      return;
    }
    void this.autoReported().then((on) => { if (!on) this.el.hidden = false; }, () => { this.el.hidden = false; });
  }
}
