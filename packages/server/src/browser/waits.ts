/**
 * An agent that hands its tab to the person waits here until they answer in Orqestria, for at most
 * 30 minutes. While it waits, the run's clock is held, so the run timeout does not count the wait.
 * Waits live in memory: the tool call that waits does not outlive the runtime either.
 */
import { m } from '@orqestria/i18n';
import type { RunClock } from '@orqestria/providers';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { ImageOwner } from '../images/service.ts';
import type { NoticeService, NoticeSubject } from '../notices.ts';
import type { WaitAnswer, WaitKind } from './mcpServer.ts';

export const BROWSER_WAIT_LIMIT_MS = 30 * 60_000;

export type WaitEnd = WaitAnswer | 'timed_out' | 'closed' | 'cancelled';

/** A wait as the UI lists it. */
export interface BrowserWait {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  owner: ImageOwner;
  runId: string | null;
  attemptId: string | null;
  tabId: string;
  kind: WaitKind;
  reason: string;
  cost: string | null;
  startedAt: string;
}

export interface WaitInput extends Omit<BrowserWait, 'id' | 'startedAt'> {
  /** The run access the wait belongs to (BrowserRunContext.key). */
  key: string;
  subject: NoticeSubject;
}

interface Open {
  wait: BrowserWait;
  key: string;
  settle(answer: WaitEnd): void;
}

export class BrowserWaits {
  private readonly open = new Map<string, Open>();
  /** Attempts whose wait ran out, and the tabs left open for the person. */
  private readonly ranOut = new Set<string>();
  private readonly ranOutTabs = new Set<string>();
  private readonly d: { events: Pick<EventStore, 'append'>; notices: Pick<NoticeService, 'notify'>; limitMs?: number };

  constructor(d: { events: Pick<EventStore, 'append'>; notices: Pick<NoticeService, 'notify'>; limitMs?: number }) {
    this.d = d;
  }

  /**
   * Ends as the person answers, after the limit (`timed_out`, which blocks the run), when the tab closes
   * (`closed`) or when the caller leaves (`cancelled`); the last two block nothing.
   */
  wait(input: WaitInput, clock?: RunClock, signal?: AbortSignal): Promise<WaitEnd> {
    const { key, subject, ...fields } = input;
    // Nobody answered this attempt's last wait: another one would hold the run as long again for the same nobody.
    if (fields.attemptId && this.ranOut.has(fields.attemptId)) return Promise.resolve('timed_out');
    const wait: BrowserWait = { ...fields, id: randomUUID(), startedAt: new Date().toISOString() };
    const release = clock?.hold();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (wait.attemptId) this.ranOut.add(wait.attemptId);
        this.ranOutTabs.add(`${key}:${wait.tabId}`);
        settle('timed_out');
      }, this.d.limitMs ?? BROWSER_WAIT_LIMIT_MS);
      const settle = (answer: WaitEnd) => {
        if (!this.open.delete(wait.id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
        release?.();
        resolve(answer);
        this.tell(() => this.d.events.append({ projectId: wait.projectId, type: 'browser.wait_ended', payload: { waitId: wait.id, projectId: wait.projectId, answer }, actor: wait.agentName }));
      };
      const leave = () => settle('cancelled');
      this.open.set(wait.id, { wait, key, settle });
      if (signal?.aborted) return settle('cancelled');
      signal?.addEventListener('abort', leave, { once: true });
      this.tell(() => this.d.events.append({ projectId: wait.projectId, type: 'browser.wait_started', payload: { wait }, actor: wait.agentName }));
      this.d.notices.notify({ type: 'needs_you', what: 'browser', agent: wait.agentName, title: wait.reason, subject });
    });
  }

  /** Telling the UI is news, not the wait itself: a failed write never strands the run. */
  private tell(write: () => unknown): void {
    try {
      write();
    } catch (error) {
      console.error(error);
    }
  }

  /** The person's answer. An approval takes approved or declined; anything else takes done. */
  answer(id: string, answer: WaitAnswer): void {
    const open = this.open.get(id);
    if (!open) throw new DomainError('conflict', m.srv_mcp_browser_wait_over());
    const fits = open.wait.kind === 'approval' ? answer === 'approved' || answer === 'declined' : answer === 'done';
    if (!fits) throw new DomainError('validation_error', m.srv_mcp_browser_wrong_answer());
    open.settle(answer);
  }

  /** The run access a wait belongs to. */
  keyOf(id: string): string | null {
    return this.open.get(id)?.key ?? null;
  }

  get(id: string): BrowserWait | null {
    return this.open.get(id)?.wait ?? null;
  }

  list(projectId: string): BrowserWait[] {
    return [...this.open.values()].map((o) => o.wait).filter((w) => w.projectId === projectId);
  }

  timedOut(attemptId: string): boolean {
    return this.ranOut.has(attemptId);
  }

  /** Whether this run's tab is one whose wait ran out: it stays open for the person to finish in. */
  timedOutTab(key: string, tabId: string): boolean {
    return this.ranOutTabs.has(`${key}:${tabId}`);
  }

  /** The tab was closed: its wait ends, without blocking anything. */
  endTab(key: string, tabId: string): void {
    for (const open of [...this.open.values()]) if (open.key === key && open.wait.tabId === tabId) open.settle('closed');
  }

  /** The run ended: its waits settle as timed out, without blocking anything. */
  cancelFor(key: string): void {
    for (const open of [...this.open.values()]) if (open.key === key) open.settle('timed_out');
  }
}
