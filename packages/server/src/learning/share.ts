/**
 * Opt-in sharing of the structural run record with orqestria.com (docs/superpowers/specs/2026-10-30-learning-telemetry.md):
 * when a run ends (done, blocked, the budget used up) and `learning.share` is on, the project's record (runRecord.ts)
 * goes to DEFAULT_LEARNING_URL once, under an anonymous installation id that is neither the licence key nor an email.
 * Off by default, and nothing is queued or retried: a failed upload is logged once, and the next run end sends the
 * next record. The receiving endpoint is a separate piece of work on the account server.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import type { EventStore, StoredEvent } from '../events.ts';
import type { SettingsStore } from '../settings.ts';
import type { RuntimeVersion } from '../version.ts';
import { runRecord, type RunRecord } from './runRecord.ts';

export const DEFAULT_LEARNING_URL = 'https://orqestria.com/api/learning/runs';
export const LEARNING_TIMEOUT_MS = 10_000;
/** The events that end a run (orchestrator.ts): done, or blocked, the budget's end among the blocks. */
const RUN_ENDS = ['run.completed', 'run.blocked'] as const;
type RunEnd = (typeof RUN_ENDS)[number];
/** A block that waits for a CLI's quota is a pause the run leaves on its own, not an end. */
const PAUSES: ReadonlySet<string> = new Set(['waiting_providers']);

/** What one upload carries: the id, which event ended the run, and the record. */
export interface LearningUpload {
  installationId: string;
  event: RunEnd;
  record: RunRecord;
}

/** The one request this makes: the record as JSON, no cookies, no other header. */
export type LearningFetch = (url: string, init: { method: 'POST'; headers: { 'content-type': 'application/json' }; body: string; signal: AbortSignal; cache: 'no-store'; credentials: 'omit' }) => Promise<{ ok: boolean; status: number }>;

/** Where a runtime sends: a release to orqestria.com, a source checkout only when told where (as updates.ts looks). */
export function learningUrlFor(version: RuntimeVersion, env: NodeJS.ProcessEnv): string | null {
  if (env.ORQESTRIA_LEARNING_URL) return env.ORQESTRIA_LEARNING_URL;
  return version.source === 'release' ? DEFAULT_LEARNING_URL : null;
}

export class LearningShare {
  private readonly d: { db: Db; events: EventStore; settings: SettingsStore; url: string | null; fetch: LearningFetch; timeoutMs: number };
  private unsubscribe: (() => void) | null = null;

  constructor(deps: { db: Db; events: EventStore; settings: SettingsStore; url: string | null; fetch?: LearningFetch; timeoutMs?: number }) {
    this.d = { ...deps, fetch: deps.fetch ?? ((url, init) => globalThis.fetch(url, init)), timeoutMs: deps.timeoutMs ?? LEARNING_TIMEOUT_MS };
  }

  /** Follows the run ends from now on; nothing to follow without a place to send to. */
  start(): void {
    if (this.unsubscribe || this.d.url === null) return;
    this.unsubscribe = this.d.events.subscribe((event) => this.onEvent(event));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The installation's anonymous id: a UUID made on the first upload and kept in the settings table. */
  installationId(): string {
    const saved = this.d.settings.get('learning.installationId');
    if (saved) return saved;
    const id = randomUUID();
    this.d.settings.update({ 'learning.installationId': id }, 'system');
    return id;
  }

  /** Never throws: the orchestrator's event reaches the run's own subscribers whatever happens here. */
  private onEvent(event: StoredEvent): void {
    try {
      if (!event.projectId || !RUN_ENDS.some((type) => type === event.type)) return;
      const code = (event.payload.detail as { code?: unknown } | undefined)?.code;
      if (event.type === 'run.blocked' && typeof code === 'string' && PAUSES.has(code)) return;
      if (!this.d.settings.get('learning.share')) return;
      const upload: LearningUpload = { installationId: this.installationId(), event: event.type as RunEnd, record: runRecord(this.d.db, event.projectId) };
      void this.send(upload);
    } catch (error) {
      this.failed(error);
    }
  }

  private async send(upload: LearningUpload): Promise<void> {
    try {
      const res = await this.d.fetch(this.d.url!, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(upload),
        signal: AbortSignal.timeout(this.d.timeoutMs), cache: 'no-store', credentials: 'omit',
      });
      if (!res.ok) this.failed(new Error(`HTTP ${res.status}`));
    } catch (error) {
      this.failed(error);
    }
  }

  /** One line per upload that did not arrive; no retry, the next run end sends the next record. */
  private failed(error: unknown): void {
    console.info('learning: the run record was not sent; the next run end sends the next one:', error instanceof Error ? error.message : String(error)); // i18n-ignore: log line
  }
}
