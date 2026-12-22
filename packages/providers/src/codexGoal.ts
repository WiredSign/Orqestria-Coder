/**
 * Codex's goal loop over its app-server (`codex app-server --listen stdio://`). `codex exec` runs one
 * goal turn and exits; a thread goal keeps turning until Codex's goal judge calls it complete, blocked
 * or out of budget. Checked 2026-11-05 with codex 0.155.0:
 * - `thread/goal/set` on a lasting thread starts the first turn itself, and the loop goes on by itself;
 * - an ephemeral thread refuses goals ("ephemeral thread does not support goals"): the thread lasts,
 *   in the run's disposable home;
 * - the server exits with code 0 when its stdin closes, which is how a run ends.
 */
import { isRecord, str } from './stream.ts';
import type { LineDriver } from './process.ts';

export interface CodexGoalOptions {
  cwd: string;
  /** The goal: where the full instructions are, and the condition (backend goalCondition). */
  objective: string;
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** None: the configuration's default model. */
  model?: string;
  /** The run's full instructions: the thread's developer instructions (`thread/start`, codex 0.155.0). */
  instructions?: string;
}

/**
 * Notifications a run does not need. Token deltas, a repeated full diff after every edit and
 * moderation data would fill the captured output; the completed items carry what the run keeps.
 */
export const CODEX_GOAL_QUIET = [
  'item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
  'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/fileChange/patchUpdated', 'item/plan/delta',
  'item/mcpToolCall/progress', 'turn/diff/updated', 'turn/plan/updated', 'turn/moderationMetadata', 'rawResponse/completed',
  'rawResponseItem/completed', 'process/outputDelta', 'command/exec/outputDelta', 'mcpServer/startupStatus/updated',
];

/** A goal in one of these states turns no more. */
const GOAL_ENDS = new Set(['complete', 'blocked', 'budgetLimited', 'usageLimited']);

/** After a turn with the goal still active, how long the loop may take to start its next turn. */
export const CODEX_GOAL_IDLE_MS = 60_000;

const INITIALIZE = 1;
const THREAD_START = 2;
const GOAL_SET = 3;

/** App-server notifications also include native child agents; their lifecycle belongs to their own thread. */
export function codexNotificationThread(message: Record<string, unknown>): string | undefined {
  const params = isRecord(message.params) ? message.params : {};
  return str(params.threadId)
    ?? (isRecord(params.thread) ? str(params.thread.id) : undefined)
    ?? (isRecord(params.goal) ? str(params.goal.threadId) : undefined);
}

/** The response to this driver's thread/start is authoritative, even if a notification arrived first. */
export function codexRequestedThread(message: Record<string, unknown>): string | undefined {
  const result = message.id === THREAD_START && isRecord(message.result) ? message.result : {};
  return isRecord(result.thread) ? str(result.thread.id) : undefined;
}

export function codexGoalDriver(options: CodexGoalOptions): LineDriver {
  let io: { write(line: string): void; end(): void } | undefined;
  let ended = false;
  let goalEnded = false;
  let threadId: string | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const send = (value: unknown) => io?.write(JSON.stringify(value));
  const end = () => {
    clearTimeout(idle);
    if (ended) return;
    ended = true;
    io?.end();
  };
  return {
    start(channel) {
      io = channel;
      send({ id: INITIALIZE, method: 'initialize', params: {
        clientInfo: { name: 'orqestria', title: null, version: '1' },
        // As in the check above: the thread goal methods were answered with the experimental API on.
        capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: CODEX_GOAL_QUIET },
      } });
    },
    line(text) {
      let message: unknown;
      try { message = JSON.parse(text); } catch { return; }
      if (!isRecord(message) || ended) return;
      const method = str(message.method);
      const params = isRecord(message.params) ? message.params : {};
      // A request from the server (an approval, a question): nobody answers inside a run.
      if (message.id !== undefined && method) {
        send({ id: message.id, error: { code: -32601, message: 'This run takes no requests: decide within the sandbox and the instructions.' } });
        return;
      }
      if (message.id !== undefined) {
        if (message.error !== undefined) { end(); return; }
        if (message.id === INITIALIZE) {
          send({ method: 'initialized' });
          send({ id: THREAD_START, method: 'thread/start', params: {
            cwd: options.cwd, approvalPolicy: 'never', sandbox: options.sandbox, ephemeral: false,
            ...(options.model ? { model: options.model } : {}),
            ...(options.instructions ? { developerInstructions: options.instructions } : {}),
          } });
        } else if (message.id === THREAD_START) {
          threadId = codexRequestedThread(message);
          if (!threadId) { end(); return; }
          send({ id: GOAL_SET, method: 'thread/goal/set', params: { threadId, objective: options.objective, status: 'active' } });
        }
        return;
      }
      const eventThread = codexNotificationThread(message);
      if (eventThread && eventThread !== threadId) return;
      if (method === 'turn/started') clearTimeout(idle);
      if (method === 'thread/goal/updated' && isRecord(params.goal) && GOAL_ENDS.has(str(params.goal.status) ?? '')) goalEnded = true;
      if (method === 'turn/completed') {
        const status = isRecord(params.turn) ? str(params.turn.status) : undefined;
        if (goalEnded || status === 'failed' || status === 'interrupted') { end(); return; }
        // The loop starts its next turn itself; one that does not within the quiet minute has stopped.
        clearTimeout(idle);
        idle = setTimeout(end, CODEX_GOAL_IDLE_MS);
        idle.unref?.();
      }
    },
    stop() { clearTimeout(idle); },
  };
}
