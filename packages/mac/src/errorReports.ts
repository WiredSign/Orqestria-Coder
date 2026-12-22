/**
 * Automatic error reports: while the person lets errors be reported (the runtime's `errors.report`, asked beside
 * the terms when a licence is activated, switchable on the System page), each problem the app notices
 * (ProblemLog in problemReport.ts) goes to orqestria.com as it happens, and orqestria.com passes it to the
 * developers' error tracker.
 *
 * - The app knows no tracker address or key: orqestria.com keeps those, so nothing in the app reveals or
 *   misuses them, and the tracker can change without a release.
 * - What leaves is the problem as ProblemLog keeps it, already scrubbed (scrubForReport): machine code, the
 *   message with its stack, the time and where it happened, plus the version and the system. No log tail and no
 *   note: that stays for Report a Problem, which the person reads before sending.
 * - The anonymous installation id (the runtime's, never the licence key or an email) groups one machine's reports.
 * - Nothing is queued or retried, the same problem goes once an hour and at most twenty an hour: a loop that
 *   fails a thousand times sends twenty. No answer about consent (an older runtime, one that cannot be reached)
 *   sends nothing.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Problem } from './problemReport.ts';

export const ERROR_REPORT_URL = 'https://orqestria.com/api/desktop/errors'; // i18n-ignore: a URL

const SAME_AGAIN_MS = 60 * 60_000;
const WINDOW_MS = 60 * 60_000;
const MAX_PER_WINDOW = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ErrorReportConsent {
  enabled: boolean;
  installationId: string | null;
}

export interface ErrorReportMeta {
  version: string;
  platform: string;
  arch: string;
  /** The operating system's version, machine text. */
  os: string;
  locale: string;
}

export type ErrorReportFetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; credentials: 'omit'; cache: 'no-store'; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export class ErrorReports {
  private readonly consent: () => Promise<ErrorReportConsent | null>;
  private readonly meta: () => ErrorReportMeta;
  private readonly fetch: ErrorReportFetch;
  private readonly url: string;
  private readonly now: () => number;
  /** When each problem was last sent. */
  private readonly sent = new Map<string, number>();
  /** The send times inside the last hour. */
  private recent: number[] = [];

  constructor(o: { consent: () => Promise<ErrorReportConsent | null>; meta: ErrorReportMeta | (() => ErrorReportMeta); fetch?: ErrorReportFetch; url?: string; now?: () => number }) {
    this.consent = o.consent;
    const meta = o.meta;
    this.meta = typeof meta === 'function' ? meta : () => meta;
    this.fetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.url = o.url ?? ERROR_REPORT_URL;
    this.now = o.now ?? (() => Date.now());
  }

  /** A problem ProblemLog just kept; true when orqestria.com took its report. Never throws. */
  async noted(problem: Problem): Promise<boolean> {
    try {
      const consent = await this.consent();
      if (!consent?.enabled || !consent.installationId || !UUID.test(consent.installationId)) return false;
      const now = this.now();
      const key = `${problem.source}\n${problem.code}\n${problem.message.split('\n')[0]}`;
      const last = this.sent.get(key);
      if (last !== undefined && now - last < SAME_AGAIN_MS) return false;
      this.recent = this.recent.filter((at) => now - at < WINDOW_MS);
      if (this.recent.length >= MAX_PER_WINDOW) return false;
      this.sent.set(key, now);
      this.recent.push(now);
      const res = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' }, // i18n-ignore: an HTTP header
        body: JSON.stringify({ v: 1, installation: consent.installationId, event: randomBytes(16).toString('hex'), meta: this.meta(), problem }),
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

/**
 * The person's last answer, kept beside the shell's settings: a runtime that fails to start cannot say, and its
 * failure is the report most worth having. Anything unreadable is no answer, so nothing is sent.
 */
export function readSavedConsent(path: string): ErrorReportConsent | null {
  try {
    const { enabled, installationId } = JSON.parse(readFileSync(path, 'utf8')) as { enabled?: unknown; installationId?: unknown };
    if (typeof enabled !== 'boolean' || (installationId !== null && (typeof installationId !== 'string' || !UUID.test(installationId)))) return null;
    return { enabled, installationId };
  } catch {
    return null;
  }
}

export function saveConsent(path: string, consent: ErrorReportConsent): void {
  try {
    writeFileSync(path, JSON.stringify({ enabled: consent.enabled, installationId: consent.enabled ? consent.installationId : null }), { mode: 0o600 });
  } catch {
    // Not kept: the next answer from the runtime is asked again.
  }
}
