/** Standalone Board runs use the same serialized integration as Chat, without taking over Chat tasks. */
import { m } from '@orqestria/i18n';
import type { Db } from './db.ts';
import type { EventStore, StoredEvent } from './events.ts';
import type { IntegrationService } from './integration.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { WorkItemStore } from './workItems.ts';
import type { WorktreeManager } from './worktrees.ts';
import { PHASES } from './workflow/templates.ts';

export class StandaloneCompletionService {
  private unsubscribe: (() => void) | null = null;
  private readonly pending = new Set<Promise<void>>();

  private readonly d: {
    enabled?: () => boolean;
    db: Db; events: EventStore; workItems: WorkItemStore; worktrees: WorktreeManager;
    orchestrator: Pick<Orchestrator, 'latestRun'>; integration: IntegrationService;
  };

  constructor(deps: StandaloneCompletionService['d']) { this.d = deps; }

  start(): void {
    if (this.unsubscribe) return;
    if (this.isIdle()) this.recoverInterrupted();
    this.unsubscribe = this.d.events.subscribe(event => {
      if (event.type !== 'run.completed') return;
      // Completion is emitted before syncWorkItem moves the card; inspect it after that turn.
      const job = Promise.resolve().then(() => this.complete(event));
      this.pending.add(job);
      void job.finally(() => this.pending.delete(job)).catch(error => {
        console.error('standalone integration failed to record its outcome', error);
      });
    });
  }

  /** Stop accepting events. An integration already running must drain before the runtime closes its DB. */
  stop(): void { this.unsubscribe?.(); this.unsubscribe = null; }

  isIdle(): boolean { return this.pending.size === 0; }

  async waitForIdle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private recoverInterrupted(): void {
    const starts = this.d.db.prepare(`SELECT e.id, e.payload FROM events e
      JOIN work_items w ON w.id = json_extract(e.payload, '$.workItemId')
      WHERE e.type = 'standalone.integration_started' AND w.state = 'done'`).all() as Array<{ id: number; payload: string }>;
    for (const start of starts) {
      const { workItemId, runId } = JSON.parse(start.payload) as { workItemId: string; runId: string };
      if (this.d.orchestrator.latestRun(workItemId)?.id !== runId || this.chatOwns(workItemId)) continue;
      const result = this.d.db.prepare(`SELECT type FROM events WHERE id > ? AND json_extract(payload, '$.workItemId') = ?
        AND type IN ('integration.completed', 'integration.nothing_to_integrate') LIMIT 1`).get(start.id, workItemId);
      if (!result) this.d.workItems.blockIntegration(workItemId, { actor: 'runtime', reason: m.srv_work_integration_interrupted() });
    }
  }

  private async complete(event: StoredEvent): Promise<void> {
    if (!this.unsubscribe || !this.d.db.isOpen) return;
    const { workItemId, runId } = event.payload;
    if (typeof workItemId !== 'string' || typeof runId !== 'string') return;
    const run = this.d.orchestrator.latestRun(workItemId);
    if (!run || run.id !== runId || run.state !== 'completed') return;
    if (this.d.enabled?.() === false) return;
    const item = this.d.workItems.get(workItemId);
    if (item.state !== 'done' || item.type === 'epic' || item.archivedAt || this.chatOwns(workItemId)) return;
    const worktree = this.d.worktrees.forWorkItem(workItemId);
    if (!worktree || worktree.status !== 'active') return;
    const key = `standalone-integration:${runId}`;
    // A replay or restart must not retry a failed or uncertain merge automatically.
    if (this.d.db.prepare('SELECT id FROM events WHERE idempotency_key = ?').get(key)) return;
    this.d.events.append({ projectId: item.projectId, type: 'standalone.integration_started',
      payload: { workItemId, runId }, actor: event.actor, idempotencyKey: key, causationId: event.id });
    try {
      const fullTests = run.phases.some(phase => PHASES[phase].kind === 'test' && run.steps?.[phase]?.tests?.scope === 'all');
      const result = await this.d.integration.integrate(workItemId, event.actor, { automatic: true, ...(fullTests ? { testScope: 'all' as const } : {}) });
      if (result.state === 'completed' || result.state === 'nothing_to_integrate') return;
      const reason = result.state === 'conflict' ? m.srv_work_milestone_integration_conflict()
        : result.state === 'checkout_dirty' ? m.srv_work_milestone_integration_checkout_dirty()
          : m.srv_work_milestone_integration_tests_failed();
      this.d.workItems.blockIntegration(workItemId, { actor: event.actor, reason });
    } catch (error) {
      if (this.d.db.isOpen) this.d.workItems.blockIntegration(workItemId, { actor: event.actor,
        reason: error instanceof Error ? error.message : String(error) });
    }
  }

  private chatOwns(id: string): boolean {
    const visited = new Set<string>();
    for (let at: string | null = id; at && !visited.has(at);) {
      visited.add(at);
      const item = this.d.workItems.get(at);
      if (item.source === 'chat' || item.chatConversationId || this.d.db.prepare(
        'SELECT 1 FROM chat_tasks t, json_each(t.work_item_ids) j WHERE j.value = ? LIMIT 1',
      ).get(at)) return true;
      at = item.parentId;
    }
    return false;
  }
}
