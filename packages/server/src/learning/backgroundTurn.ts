/**
 * One hidden, light, read-only turn of the learning layer (a brief author's lessons, a skill distilled from a
 * recovered task) as background work. A task ends when the machine is busiest, so the turn waits for a slot it
 * may take without holding a run back, gives the slot up as soon as real work has to wait for it and takes its
 * turn again within its waiting time. A turn that ends without an answer says why: the callers record it
 * (`learning.turn_skipped`), so a loop that never learns is visible instead of silent.
 */
import type { Agent } from '../agents.ts';
import type { EventStore } from '../events.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import type { ProviderMonitor } from '../providerMonitor.ts';

/** How long a turn waits for a slot: the work that ended it is usually followed by more work on the same CLI. */
export const SLOT_WAIT_MS = 30 * 60_000;

/**
 * Why a turn gave no answer. `no_slot`: none was free in its waiting time; `provider_unavailable`: the CLI is
 * paused, held or degraded; `stopped`: the person or the shutdown stopped it; `timeout` and `failed`: the run itself.
 */
export type TurnSkip = 'no_slot' | 'provider_unavailable' | 'stopped' | 'timeout' | 'failed';
export type BackgroundTurn = { answer: string; skip?: undefined } | { answer: null; skip: TurnSkip; errorClass?: string };

export interface BackgroundTurnInput {
  agent: Agent;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  /** The model named to the CLI; absent: its own default. */
  model?: string | null | undefined;
  slotWaitMs?: number | undefined;
  /** The caller's running turns: it aborts them with 'person' or 'shutdown' to stop them. */
  runs: Set<AbortController>;
}

export async function backgroundTurn(d: { monitor: ProviderMonitor; backend: ExecutionBackend }, input: BackgroundTurnInput): Promise<BackgroundTurn> {
  const { agent } = input;
  const waitUntil = Date.now() + (input.slotWaitMs ?? SLOT_WAIT_MS);
  for (;;) {
    const controller = new AbortController();
    input.runs.add(controller);
    let timer = setTimeout(() => controller.abort('no_slot'), Math.max(0, waitUntil - Date.now()));
    const ended = (): BackgroundTurn | null => {
      if (!controller.signal.aborted) return null;
      const reason: unknown = controller.signal.reason;
      if (reason === 'yield') return Date.now() < waitUntil ? null : { answer: null, skip: 'no_slot' };
      return { answer: null, skip: reason === 'no_slot' || reason === 'timeout' ? reason : 'stopped' };
    };
    try {
      const release = await d.monitor.acquireWhenFree(agent.provider, { leaveFree: 1, onYield: () => controller.abort('yield'), signal: controller.signal });
      if (!release) return ended() ?? { answer: null, skip: 'provider_unavailable' };
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort('timeout'), input.timeoutMs);
      try {
        const result = await d.backend.run({ agent, model: input.model ?? null, weight: 'light', mode: 'read_only', cwd: input.cwd, prompt: input.prompt, role: 'lead', phase: 'chat', signal: controller.signal, webSearch: false, ...(input.model ? { turnTimeoutSec: Math.floor(input.timeoutMs / 1000) } : {}) });
        d.monitor.recordQuota(result.quota, null);
        d.monitor.recordOutcome(agent.provider, { ok: result.ok, cancelled: result.cancelled || controller.signal.aborted, errorClass: result.errorClass }, agent.name);
        if (controller.signal.aborted) {
          const end = ended();
          if (end) return end;
          continue; // it gave its slot to real work: it takes its turn again
        }
        if (!result.ok || result.answer === undefined) return { answer: null, skip: 'failed', errorClass: result.errorClass ?? 'unknown' };
        return { answer: result.answer };
      } finally {
        release();
      }
    } catch {
      if (!controller.signal.aborted) return { answer: null, skip: 'failed', errorClass: 'unknown' };
      const end = ended();
      if (end) return end;
    } finally {
      clearTimeout(timer);
      input.runs.delete(controller);
    }
  }
}

/** The trace of a learning turn that did not learn: what it was for and why it ended. */
export function recordSkippedTurn(events: EventStore, input: { projectId: string; kind: 'lessons' | 'skill_distillation'; reason: TurnSkip | 'invalid_answer' | 'document_changed'; actor: string; detail: Record<string, string> }): void {
  events.append({ projectId: input.projectId, type: 'learning.turn_skipped', payload: { kind: input.kind, reason: input.reason, ...input.detail }, actor: input.actor });
  console.warn(`learning turn skipped (${input.kind}, ${input.reason})`, input.detail); // i18n-ignore: log line
}
