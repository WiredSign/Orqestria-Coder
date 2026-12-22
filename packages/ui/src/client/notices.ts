/**
 * The notification center's types, as packages/server/src/notices.ts and noticeInbox.ts send them, and the
 * person's answer to a known limit. Re-exported by ./api.
 */
import type { OrqestriaClient, ProviderId, WaitingProvider } from './api';

/** What a notice is about, as packages/server/src/notices.ts sends it: a run of a work item, or an Agent Hub reply. */
export type NoticeSubject =
  | { kind: 'security'; projectId: string; findingId: string; title: string }
  | { kind: 'error_task'; projectId: string; workItemId: string; title: string }
  /** A run of a work item; workItemId: the task a click opens. */
  | { kind: 'run'; projectId: string; runId: string; workItemId: string; title: string }
  | { kind: 'chat'; projectId: string; conversationId: string; messageId: string }
  | { kind: 'moodboard'; projectId: string; jobId: string; title: string }
  /** A publish of the project (go-live); title: the project's name. */
  | { kind: 'publish'; projectId: string; title: string; runId: string | null }
  /** An agent CLI: no project's; title: the CLI's product name. */
  | { kind: 'cli'; projectId: null; provider: ProviderId; title: string }
  | { kind: 'disk'; projectId: null; title: string }
  /** A known limit of the project's environment; documentId: the Knowledge document that lists it; title: the project's name. */
  | { kind: 'limit'; projectId: string; limitId: string; documentId: string; title: string }
  /** A review of the whole project; title: the project's name. */
  | { kind: 'project_review'; projectId: string; reviewId: string; title: string };

/** An agent's work parked for a quota, continued, or found no CLI to run on (the notice.posted event's payload.notice). */
export type Notice =
  | { type: 'security'; advisoryId: string; packageName: string; subject: Extract<NoticeSubject, { kind: 'security' }> }
  | { type: 'error_task'; ticket: string; subject: Extract<NoticeSubject, { kind: 'error_task' }> }
  | { type: 'parked'; agent: string; subject: NoticeSubject; providers: WaitingProvider[] }
  | { type: 'resumed'; agent: string; subject: NoticeSubject }
  | { type: 'no_engine'; agent: string; subject: NoticeSubject; engines: Array<{ provider: string; state: string }> }
  | { type: 'sign_in'; agent: string; provider: ProviderId; ranOn: ProviderId; subject: NoticeSubject }
  /** An Agent Hub task waits for the person: a stuck work item, or the start or merge to approve. */
  | { type: 'needs_you'; what: 'stuck' | 'start' | 'merge' | 'browser'; agent: string; title: string; subject: NoticeSubject }
  /** Merged work went live, waits for the person to publish it, or its publish failed; title: the project's name. */
  | { type: 'golive'; what: 'published' | 'waiting' | 'failed'; title: string; url: string | null; subject: NoticeSubject }
  | { type: 'moodboard'; what: 'completed' | 'failed' | 'stale'; kind: 'search' | 'distill'; count: number; requestedCount: number; title: string; subject: Extract<NoticeSubject, { kind: 'moodboard' }> }
  /** An agent CLI's version was put back, fails the check, or stays although it fails; missing: machine text. */
  | { type: 'cli'; what: 'rolled_back' | 'broken_elsewhere' | 'went_forward'; version: string; missing: string[]; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  /** A CLI's saved login ends soon. */
  | { type: 'sign_in_ending'; provider: ProviderId; endsAt: string; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  /** A model family the CLI no longer offers runs on the one that took over. */
  | { type: 'model_successor'; from: string; to: string; subject: Extract<NoticeSubject, { kind: 'cli' }> }
  | { type: 'disk'; freeGb: number; subject: Extract<NoticeSubject, { kind: 'disk' }> }
  /** The team cannot reach something it needs, and only the person can give the access; text: the reviewer's sentence. */
  | { type: 'known_limit'; text: string; subject: Extract<NoticeSubject, { kind: 'limit' }> }
  /** The project lead's review found new problems that block the goal, or has questions for the person. */
  | { type: 'project_review'; blocking: number; asks: number; subject: Extract<NoticeSubject, { kind: 'project_review' }> };

/** Where a test notification went: Orqestria's own app, Script Editor (osascript), or nowhere and why. */
/** shell: through the Mac app Orqestria runs in. */
export type NoticeRoute = 'applet' | 'osascript' | 'shell' | 'off' | 'unsupported';

/** A notice kept in the notification center (packages/server/src/noticeInbox.ts); id: its notice.posted event's. */
export interface InboxNotice {
  id: number;
  /** null: a notice of no project (an agent CLI's). */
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

/** The person's answer to a known limit of a project's environment: they fixed it, or it stays and the team works around it. */
export function answerKnownLimit(client: Pick<OrqestriaClient, 'request'>, projectId: string, limitId: string, answer: 'fixed' | 'keep'): Promise<{ answered: boolean }> {
  return client.request<{ answered: boolean }>('POST', `/api/projects/${encodeURIComponent(projectId)}/known-limits/${encodeURIComponent(limitId)}/answer`, { answer });
}
