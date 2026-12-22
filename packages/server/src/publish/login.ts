/**
 * Signing in to a provider CLI from the Orqestria page (design D4). `vercel login` is run as a child
 * process with no terminal; it prints a link and a code (the OAuth device flow), the page shows them,
 * and the person approves in their own browser. Rules from spike S1 (spikes doc §2):
 *
 * - the link and code are on **stderr**, as `Visit https://vercel.com/oauth/device?user_code=XXXX-XXXX`.
 *   Only that line counts: the telemetry notice and the footer print other vercel.com links;
 * - the child gets `CI=1`, or the CLI opens the OS browser by itself (a second tab, approved before
 *   the person has seen the code);
 * - an unapproved code ends with a silent exit 1 after about 10 minutes, so Orqestria keeps its own
 *   deadline (`expiresAfterMs`) and stops the child's whole process group when it passes;
 * - success is `whoami` saying so, checked every 2 s, never the exit code alone.
 *
 * A folder that is already signed in is reported as connected at once and no login is started;
 * `fresh: true` signs the folder out first (for another account, or after the sign-in went bad), so
 * a stale sign-in can never pass for the one the person is about to approve.
 */
import { randomUUID } from 'node:crypto';
import type { RunResult } from '@orqestria/providers';
import { pause } from './retry.ts';
import type { PublishTools, ToolId } from './tools.ts';
import { assertTool, failureReason, logTailOf, stripControlSequences } from './tools.ts';
import type { SanitizedError } from './types.ts';

export type LoginState = 'starting' | 'waiting' | 'done' | 'expired' | 'failed';

export interface LoginSession {
  id: string;
  tool: ToolId;
  state: LoginState;
  link: string | null;
  code: string | null;
  account: { id: string; name: string } | null;
  error: SanitizedError | null;
  /** When the code stops being good (ISO time): the page counts down to it. */
  expiresAt: string;
}

export interface LoginSessionsOptions {
  tools: PublishTools;
  /** How long a sign-in may take; the device code lives 10 minutes. */
  expiresAfterMs?: number;
  /** How often `whoami` is asked while the person is approving. */
  pollMs?: number;
  /** After a proven sign-in, how long the CLI gets to exit by itself before its group is stopped. */
  exitGraceMs?: number;
  /** How long to wait before looking again when a login CLI says it succeeded and `whoami` does not agree (yet). */
  whoamiRetryMs?: number;
}

/** Group 1 the link, group 2 the code (spikes doc §2). The anchors keep a link in the middle of a sentence out. */
const DEVICE_LINK = /^[ \t]*Visit[ \t]+(https:\/\/vercel\.com\/oauth\/device\?user_code=([A-Z0-9]{4}-[A-Z0-9]{4}))[ \t]*$/;
const DEFAULT_EXPIRES_AFTER_MS = 10 * 60_000;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_EXIT_GRACE_MS = 3000;
const DEFAULT_WHOAMI_RETRY_MS = 1000;
/** Looks at `whoami` after a login CLI that exited 0, besides the first one. */
const WHOAMI_RETRIES = 3;
/** Our deadline stops the child first; the process runner's own timeout, this much later, is only a backstop. */
const BACKSTOP_MS = 60_000;
const KEEP_TAIL_LINES = 40;

interface Live {
  session: LoginSession;
  abort: AbortController;
  /** The last lines the CLI printed, for the error text of a failure. */
  tail: string[];
  timedOut: boolean;
  closed: boolean;
  /** The login CLI has ended; nothing is left to stop. */
  exited: boolean;
  /** Started with `fresh` (signed out first): a new code for it signs out again (`restart`). */
  fresh: boolean;
  poll: NodeJS.Timeout | undefined;
  deadline: NodeJS.Timeout | undefined;
  grace: NodeJS.Timeout | undefined;
  finished: Promise<void>;
}

const isActive = (state: LoginState): boolean => state === 'starting' || state === 'waiting';

function snapshot(session: LoginSession): LoginSession {
  return { ...session, account: session.account && { ...session.account }, error: session.error && { ...session.error } };
}

export class LoginSessions {
  private readonly tools: PublishTools;
  private readonly expiresAfterMs: number;
  private readonly pollMs: number;
  private readonly exitGraceMs: number;
  private readonly whoamiRetryMs: number;
  private readonly live = new Map<string, Live>();

  constructor(options: LoginSessionsOptions) {
    this.tools = options.tools;
    this.expiresAfterMs = options.expiresAfterMs ?? DEFAULT_EXPIRES_AFTER_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.exitGraceMs = options.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    this.whoamiRetryMs = options.whoamiRetryMs ?? DEFAULT_WHOAMI_RETRY_MS;
  }

  /**
   * Starts a sign-in, or returns the one for this tool that is still going (a reload, a second click):
   * two logins would write the same config folder.
   *
   * The session starts as `starting` and the first thing it does is ask `whoami`: when somebody is
   * signed in already, it ends as `done` with that account (a moment later, without a child process).
   * With `fresh`, it signs the folder out first and then starts the device flow.
   */
  start(tool: ToolId, options: { fresh?: boolean } = {}): LoginSession {
    assertTool(tool);
    for (const entry of this.live.values()) {
      if (entry.session.tool === tool && isActive(entry.session.state)) return snapshot(entry.session);
    }
    const session: LoginSession = {
      id: randomUUID(),
      tool,
      state: 'starting',
      link: null,
      code: null,
      account: null,
      error: null,
      expiresAt: new Date(Date.now() + this.expiresAfterMs).toISOString(),
    };
    const fresh = options.fresh === true;
    const entry: Live = { session, abort: new AbortController(), tail: [], timedOut: false, closed: false, exited: false, fresh, poll: undefined, deadline: undefined, grace: undefined, finished: Promise.resolve() };
    this.live.set(session.id, entry);
    entry.finished = this.run(entry, fresh).catch(() => {
      this.settle(entry, 'failed', { error: { reason: 'unknown' } });
      this.stopTimers(entry);
    });
    return snapshot(session);
  }

  get(id: string): LoginSession | null {
    const entry = this.live.get(id);
    return entry ? snapshot(entry.session) : null;
  }

  /**
   * Cancels a sign-in that is still going: the session becomes `expired` (the person starts again) and
   * the login CLI's whole process group is stopped before this resolves. A session that has ended
   * is left as it is. Null for an id it does not know.
   */
  async cancel(id: string): Promise<LoginSession | null> {
    const entry = this.live.get(id);
    if (!entry) return null;
    if (isActive(entry.session.state)) {
      this.settle(entry, 'expired', {});
      entry.abort.abort();
      await entry.finished;
    }
    return snapshot(entry.session);
  }

  /**
   * Get a New Code (Ruling 110): the session is cancelled, its login CLI's process group stopped, and a
   * new session starts for the same CLI, signing the folder out first again when the old one did
   * (another account) and had not signed in yet. Null for an id it does not know.
   */
  async restart(id: string): Promise<LoginSession | null> {
    const entry = this.live.get(id);
    if (!entry) return null;
    await this.cancel(id);
    // A sign-in that is done stays signed in: the new session only finds it again.
    return this.start(entry.session.tool, { fresh: entry.fresh && entry.session.state !== 'done' });
  }

  /** Stops every sign-in that is still going, children included. For shutdown and for tests. */
  async close(): Promise<void> {
    const entries = [...this.live.values()];
    for (const entry of entries) {
      entry.closed = true;
      entry.abort.abort();
    }
    await Promise.all(entries.map((entry) => entry.finished));
  }

  // ------------------------------------------------------------ one session

  private async run(entry: Live, fresh: boolean): Promise<void> {
    const { tools } = this;
    const { tool } = entry.session;
    entry.deadline = setTimeout(() => {
      entry.timedOut = true;
      entry.abort.abort();
    }, this.expiresAfterMs);
    const { signal } = entry.abort;
    let result: RunResult;
    try {
      if (fresh) {
        const loggedOut = await tools.logout(tool, signal);
        if (this.interrupted(entry)) return this.end(entry);
        // The exit code of a logout says little (signed out already, a revoke that failed): whoami decides.
        if (await tools.whoami(tool, signal)) {
          if (this.interrupted(entry)) return this.end(entry);
          const lines = stripControlSequences(`${loggedOut.stdout}\n${loggedOut.stderr}`).split('\n').filter((line) => line.trim() !== '');
          this.settle(entry, 'failed', { error: { reason: 'unknown', logTail: logTailOf(lines) } });
          return this.end(entry);
        }
      } else {
        const who = await tools.whoami(tool, signal);
        if (this.interrupted(entry)) return this.end(entry);
        if (who) {
          this.settle(entry, 'done', { account: who.account });
          return this.end(entry);
        }
      }
      if (this.interrupted(entry)) return this.end(entry);
      result = await tools.run(tool, ['login'], {
        cwd: tools.configDir(tool),
        timeoutMs: this.expiresAfterMs + BACKSTOP_MS,
        signal,
        env: { CI: '1' },
        onLine: (line, stream) => this.onLine(entry, line, stream),
      });
    } catch (error) {
      const missing = (error as { details?: { reason?: unknown } }).details?.reason;
      this.settle(entry, 'failed', { error: { reason: missing === 'tool_missing' || missing === 'version_mismatch' ? missing : 'unknown' } });
      return this.end(entry);
    }
    entry.exited = true;
    this.stopTimers(entry);
    if (entry.closed || !isActive(entry.session.state)) return;

    // The CLI is gone without the poll having seen a sign-in: ask once more before deciding what happened.
    let who = await tools.whoami(tool);
    // A CLI that exited 0 says it signed in; if whoami disagrees, its credentials may not be readable yet: look again a few times.
    for (let retry = 0; !who && result.exitCode === 0 && !entry.timedOut && retry < WHOAMI_RETRIES; retry += 1) {
      if (!(await pause(this.whoamiRetryMs, signal))) break;
      who = await tools.whoami(tool);
    }
    if (entry.closed || !isActive(entry.session.state)) return;
    if (who) this.settle(entry, 'done', { account: who.account });
    else if (entry.timedOut) this.settle(entry, 'expired', {});
    // An unapproved code ends in a silent exit 1 (S1), and so does a denied one: either way, start again.
    else if (result.exitCode === 1 && entry.session.link !== null) this.settle(entry, 'expired', {});
    else if (result.exitCode === 0) this.settle(entry, 'failed', { error: { reason: 'not_signed_in', logTail: logTailOf(entry.tail) } });
    else this.settle(entry, 'failed', { error: { reason: failureReason(entry.tail.join('\n')), logTail: logTailOf(entry.tail) } });
  }

  /** The session is being stopped (the deadline, a cancel, a close) or has ended: the steps before the login stop too. */
  private interrupted(entry: Live): boolean {
    return entry.closed || entry.abort.signal.aborted || !isActive(entry.session.state);
  }

  /** The end of `run` without a login CLI to look at: a deadline that passed meanwhile is an expiry. */
  private end(entry: Live): void {
    if (entry.timedOut) this.settle(entry, 'expired', {});
    entry.exited = true;
    this.stopTimers(entry);
  }

  private onLine(entry: Live, line: string, stream: 'stdout' | 'stderr'): void {
    entry.tail.push(line);
    if (entry.tail.length > KEEP_TAIL_LINES) entry.tail.shift();
    if (stream !== 'stderr' || entry.session.state !== 'starting') return;
    const found = DEVICE_LINK.exec(line);
    if (!found) return;
    entry.session.link = found[1] ?? null;
    entry.session.code = found[2] ?? null;
    entry.session.state = 'waiting';
    this.schedulePoll(entry);
  }

  private schedulePoll(entry: Live): void {
    entry.poll = setTimeout(() => void this.pollOnce(entry), this.pollMs);
  }

  /** Never rejects: it runs from a timer, where nothing would catch a rejection and the server would exit. */
  private async pollOnce(entry: Live): Promise<void> {
    try {
      if (!isActive(entry.session.state)) return;
      const who = await this.tools.whoami(entry.session.tool, entry.abort.signal);
      // Ended meanwhile, or being stopped (the deadline, a close): `run` decides what the end means.
      if (!isActive(entry.session.state) || entry.abort.signal.aborted) return;
      if (who) {
        this.settle(entry, 'done', { account: who.account });
        // Let the CLI finish what it is writing; stop its group only if it does not exit by itself.
        if (!entry.exited) entry.grace = setTimeout(() => entry.abort.abort(), this.exitGraceMs);
      } else {
        this.schedulePoll(entry);
      }
    } catch {
      // whoami could not even start (the config folder cannot be made): the sign-in cannot be checked, so it cannot finish.
      this.settle(entry, 'failed', { error: { reason: 'unknown' } });
      entry.abort.abort();
    }
  }

  /** Moves a session that is still going to its end state; a session that has ended stays as it is. */
  private settle(entry: Live, state: LoginState, patch: Partial<Pick<LoginSession, 'account' | 'error'>>): void {
    if (!isActive(entry.session.state)) return;
    Object.assign(entry.session, patch, { state });
    clearTimeout(entry.poll);
    entry.poll = undefined;
  }

  private stopTimers(entry: Live): void {
    clearTimeout(entry.deadline);
    clearTimeout(entry.poll);
    clearTimeout(entry.grace);
    entry.deadline = undefined;
    entry.poll = undefined;
    entry.grace = undefined;
  }
}
