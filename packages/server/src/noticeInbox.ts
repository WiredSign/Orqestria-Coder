/**
 * The notification center behind the bell in the app's header: every notice the runtime posts
 * (notices.ts) is kept here under its notice.posted event's id, with when the person read it. The
 * toast is the instant signal; this is the history. One inbox for all projects, as the header stands
 * above every project and a notice names its own.
 */
import { now, type Db } from './db.ts';
import type { StoredEvent } from './events.ts';
import type { Notice } from './notices.ts';

export interface InboxNotice {
  /** The notice.posted event's id. */
  id: number;
  /** null: about no project (a CLI's update). */
  projectId: string | null;
  notice: Notice;
  createdAt: string;
  readAt: string | null;
}

export interface InboxPage {
  /** Newest first. */
  notices: InboxNotice[];
  unread: number;
  /** The `before` of the next page; null on the last one. */
  next: number | null;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

interface Row { id: number; project_id: string | null; notice: string; created_at: string; read_at: string | null }

export class NoticeInbox {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Keeps a just-posted notice, unread. Call it in the transaction that appended the event. */
  keep(event: StoredEvent): void {
    const notice = event.payload.notice;
    if (event.type !== 'notice.posted' || !notice) return;
    this.db.prepare('INSERT INTO notices (id, project_id, notice, created_at) VALUES (?, ?, ?, ?)')
      .run(event.id, event.projectId, JSON.stringify(notice), event.createdAt);
  }

  /** A page of notices older than `before` (all, without it), newest first, and how many are unread. */
  page(options: { before?: number; limit?: number }): InboxPage {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const rows = (options.before
      ? this.db.prepare('SELECT * FROM notices WHERE id < ? ORDER BY id DESC LIMIT ?').all(options.before, limit + 1)
      : this.db.prepare('SELECT * FROM notices ORDER BY id DESC LIMIT ?').all(limit + 1)) as unknown as Row[];
    const more = rows.length > limit;
    const notices = rows.slice(0, limit).map(toNotice);
    return { notices, unread: this.unread(), next: more ? notices[notices.length - 1]!.id : null };
  }

  unread(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM notices WHERE read_at IS NULL').get() as { n: number }).n;
  }

  /** Marks one notice read; false when it was read already or is not there. */
  markRead(id: number): boolean {
    return Number(this.db.prepare('UPDATE notices SET read_at = ? WHERE id = ? AND read_at IS NULL').run(now(), id).changes) > 0;
  }

  /**
   * Marks every notice read up to `through`, the newest the person saw (all, without it): one that
   * arrived after the list was shown stays unread. Returns how many it marked.
   */
  markAllRead(through?: number): number {
    const result = through === undefined
      ? this.db.prepare('UPDATE notices SET read_at = ? WHERE read_at IS NULL').run(now())
      : this.db.prepare('UPDATE notices SET read_at = ? WHERE read_at IS NULL AND id <= ?').run(now(), through);
    return Number(result.changes);
  }
}

function toNotice(row: Row): InboxNotice {
  return { id: row.id, projectId: row.project_id, notice: JSON.parse(row.notice) as Notice, createdAt: row.created_at, readAt: row.read_at };
}
