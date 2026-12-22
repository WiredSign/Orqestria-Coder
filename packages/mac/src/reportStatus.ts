import { readFileSync, writeFileSync } from 'node:fs';

/**
 * The problems this machine reported (Report a Problem) and whether the developers fixed them. The shell keeps
 * the references it sent, asks orqestria.com about the open ones, and tells the person once when one is fixed.
 * A reference is a random UUID; nothing else of the report is kept here.
 */

const KEEP = 50;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ReportStatus {
  reference: string;
  state: 'received' | 'fixed' | 'unknown';
  version?: string;
}

interface Reported {
  reference: string;
  /** The version the report was sent from. */
  version: string;
  at: number;
}

export class ReportedProblems {
  private reports: Reported[];
  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    this.reports = ReportedProblems.read(file);
  }

  add(reference: string, version: string): void {
    if (!UUID.test(reference)) return;
    this.reports = [...this.fresh().filter((r) => r.reference !== reference), { reference, version, at: this.now() }].slice(-KEEP);
    this.save();
  }

  /** The references still waiting for a fix, oldest first. */
  pending(): string[] {
    return this.fresh().map((r) => r.reference);
  }

  /** Takes orqestria.com's answer; returns the reports fixed since the last answer, each only once. */
  settle(statuses: Record<string, Omit<ReportStatus, 'reference'>>): ReportStatus[] {
    const fixed: ReportStatus[] = [];
    const open = this.fresh().filter((r) => {
      const status = statuses[r.reference];
      if (status?.state !== 'fixed' || !status.version) return true;
      fixed.push({ reference: r.reference, state: 'fixed', version: status.version });
      return false;
    });
    if (fixed.length || open.length !== this.reports.length) {
      this.reports = open;
      this.save();
    }
    return fixed;
  }

  private fresh(): Reported[] {
    const since = this.now() - KEEP_MS;
    return this.reports.filter((r) => r.at > since);
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify({ reports: this.reports }), { mode: 0o600 });
    } catch {
      // Without the file the person is not told about a fix; the report itself already arrived.
    }
  }

  private static read(file: string): Reported[] {
    try {
      const { reports } = JSON.parse(readFileSync(file, 'utf8')) as { reports?: unknown };
      if (!Array.isArray(reports)) return [];
      return reports.filter((r): r is Reported => typeof r === 'object' && r !== null
        && typeof r.reference === 'string' && UUID.test(r.reference)
        && typeof r.version === 'string' && typeof r.at === 'number');
    } catch {
      return [];
    }
  }
}

export const REPORT_STATUS_URL = 'https://orqestria.com/api/desktop/problem-reports/status'; // i18n-ignore: a URL
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/;

type StatusFetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; credentials: 'omit'; cache: 'no-store'; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Asks orqestria.com about the given references; only answers that fit come back, {} on any failure. */
export async function fetchStatuses(references: string[], o: { fetch?: StatusFetch; url?: string } = {}): Promise<Record<string, Omit<ReportStatus, 'reference'>>> {
  if (!references.length) return {};
  const fetch: StatusFetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  try {
    const res = await fetch(o.url ?? REPORT_STATUS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' }, // i18n-ignore: an HTTP header
      body: JSON.stringify({ references }),
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return {};
    const { statuses } = (await res.json()) as { statuses?: unknown };
    if (typeof statuses !== 'object' || statuses === null) return {};
    const out: Record<string, Omit<ReportStatus, 'reference'>> = {};
    for (const reference of references) {
      const s = (statuses as Record<string, unknown>)[reference] as { state?: unknown; version?: unknown } | undefined;
      if (s?.state === 'received' || s?.state === 'unknown') out[reference] = { state: s.state };
      else if (s?.state === 'fixed' && typeof s.version === 'string' && VERSION.test(s.version)) out[reference] = { state: 'fixed', version: s.version };
    }
    return out;
  } catch {
    return {};
  }
}

function newer(a: string, b: string): number {
  const x = a.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  const y = b.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/**
 * The version a report was fixed in, and whether to offer the update: only when the running app is older and
 * this machine's own update check offers a version with the fix that the licence covers (`renew` means it does not).
 */
export function fixedIn(version: string, running: string, offer: { version: string; renew?: string | null } | null): { version: string; update: boolean } {
  return { version, update: newer(version, running) > 0 && Boolean(offer) && !offer!.renew && newer(offer!.version, version) >= 0 };
}
