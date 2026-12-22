/**
 * Durable event log (ENGINEERING.md "State machines": persist transitions with sequence, actor,
 * reason and idempotency key). Events are appended in the same transaction as the state change
 * they describe and are only published to live subscribers after that transaction commits, so a
 * subscriber never sees an event that was rolled back.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { m } from '@orqestria/i18n';
import { afterCommit, now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';

export interface StoredEvent {
  /** Global, strictly increasing sequence; used for SSE replay (Last-Event-ID). */
  id: number;
  projectId: string | null;
  /** Gap-free sequence within the project; null for global events (agents). */
  projectSeq: number | null;
  type: string;
  payload: Record<string, unknown>;
  actor: string;
  idempotencyKey: string | null;
  causationId: number | null;
  createdAt: string;
}

export interface AppendInput {
  projectId: string | null;
  type: string;
  payload: Record<string, unknown>;
  actor: string;
  /** Same key + same payload returns the stored event; same key + different payload is an error. */
  idempotencyKey?: string;
  causationId?: number;
}

interface EventRow {
  id: number;
  project_id: string | null;
  project_seq: number | null;
  type: string;
  payload: string;
  payload_hash: string;
  actor: string;
  idempotency_key: string | null;
  causation_id: number | null;
  created_at: string;
}

export class EventStore {
  private readonly db: Db;
  private readonly emitter = new EventEmitter();

  constructor(db: Db) {
    this.db = db;
    this.emitter.setMaxListeners(0);
  }

  append(input: AppendInput): StoredEvent {
    return transaction(this.db, () => {
      const payload = JSON.stringify(input.payload);
      const hash = createHash('sha256').update(`${input.type}\n${input.projectId ?? ''}\n${payload}`).digest('hex');
      if (input.idempotencyKey) {
        const existing = this.db.prepare('SELECT * FROM events WHERE idempotency_key = ?').get(input.idempotencyKey) as EventRow | undefined;
        if (existing) {
          if (existing.payload_hash !== hash) {
            throw new DomainError('idempotency_conflict', m.srv_work_idempotency_conflict(), { idempotencyKey: input.idempotencyKey });
          }
          return toEvent(existing);
        }
      }
      let projectSeq: number | null = null;
      if (input.projectId) {
        const row = this.db.prepare('SELECT COALESCE(MAX(project_seq), 0) + 1 AS next FROM events WHERE project_id = ?').get(input.projectId) as { next: number };
        projectSeq = row.next;
      }
      const row = this.db.prepare(`
        INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, idempotency_key, causation_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `).get(
        input.projectId,
        projectSeq,
        input.type,
        payload,
        hash,
        input.actor,
        input.idempotencyKey ?? null,
        input.causationId ?? null,
        now(),
      ) as unknown as EventRow;
      const event = toEvent(row);
      afterCommit(this.db, () => this.emitter.emit('event', event));
      return event;
    });
  }

  /**
   * Events after a global sequence number, optionally for one project, oldest first. With a
   * project, `alsoGlobal` names the types of project-less events that belong to every project's feed.
   */
  readAfter(options: { after?: number; projectId?: string; alsoGlobal?: readonly string[]; limit?: number } = {}): StoredEvent[] {
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
    const after = options.after ?? 0;
    const global = options.alsoGlobal ?? [];
    const rows = options.projectId
      ? this.db.prepare(`SELECT * FROM events WHERE id > ? AND (project_id = ?${global.length ? ` OR (project_id IS NULL AND type IN (${global.map(() => '?').join(', ')}))` : ''}) ORDER BY id LIMIT ?`)
        .all(after, options.projectId, ...global, limit)
      : this.db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?').all(after, limit);
    return (rows as unknown as EventRow[]).map(toEvent);
  }

  /**
   * A project's events of one type whose payload has the text `value` in its top-level field `field`,
   * oldest first. For a state machine that asks its own trail what happened to one thing and in which
   * order (the `id`s order them): the trail keeps what the machine's state no longer does.
   */
  matching(projectId: string, type: string, field: string, value: string): StoredEvent[] {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field)) throw new TypeError('An event payload field is a plain name.'); // i18n-ignore: a programming error
    const rows = this.db.prepare('SELECT * FROM events WHERE project_id = ? AND type = ? AND json_extract(payload, ?) = ? ORDER BY id')
      .all(projectId, type, `$.${field}`, value);
    return (rows as unknown as EventRow[]).map(toEvent);
  }

  /** A complete local export, including previous workspaces, scoped to a single project and event type. */
  projectHistory(projectId: string, type: string): StoredEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE project_id = ? AND type = ? ORDER BY id').all(projectId, type);
    return (rows as unknown as EventRow[]).map(toEvent);
  }

  lastId(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get() as { id: number }).id;
  }

  /** Live events after commit. Returns an unsubscribe function. */
  subscribe(listener: (event: StoredEvent) => void): () => void {
    const guarded = isolated('event', listener);
    this.emitter.on('event', guarded);
    return () => this.emitter.off('event', guarded);
  }

  /**
   * Noisy progress (agent activity) is published live but never stored: the PRD keeps stable
   * records separate from execution noise. Ephemeral events have no sequence and are not replayed.
   */
  publishEphemeral(event: EphemeralEvent): void {
    this.emitter.emit('ephemeral', { ...event, createdAt: now() });
  }

  subscribeEphemeral(listener: (event: EphemeralEvent & { createdAt: string }) => void): () => void {
    const guarded = isolated('ephemeral event', listener);
    this.emitter.on('ephemeral', guarded);
    return () => this.emitter.off('ephemeral', guarded);
  }
}

/**
 * Subscribers run after the write committed, often from a timer or a child's output handler. One that throws
 * must not make the stored write look failed (its caller might repeat it), keep the event from the others,
 * or end the runtime.
 */
function isolated<T>(what: string, listener: (event: T) => void): (event: T) => void {
  return (event) => {
    try { listener(event); } catch (error) { console.error(`${what} subscriber failed`, error); }
  };
}

export interface EphemeralEvent {
  projectId: string;
  type: string;
  payload: Record<string, unknown>;
}

function toEvent(row: EventRow): StoredEvent {
  return {
    id: row.id,
    projectId: row.project_id,
    projectSeq: row.project_seq,
    type: row.type,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    actor: row.actor,
    idempotencyKey: row.idempotency_key,
    causationId: row.causation_id,
    createdAt: row.created_at,
  };
}
