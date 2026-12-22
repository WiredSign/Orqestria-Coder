/**
 * A person's message in a task's thread gets an answer there at once. The agent that leads the
 * task's work (else the project lead) reads the task, the thread and what is asked of the person,
 * and answers in plain words, read-only. It also says what the message asks for: nothing (the
 * message reaches the working agents at their next step, orchestrator.userNotes), a change (the
 * phase starts again) or a stop (the run pauses); the runtime does that, never the agent. A newer message while an answer is written
 * replaces it, and the answer covers every message since the last one. When no agent can answer,
 * the thread says so (comment.reply_failed), so a message is never left in silence.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Agent, AgentRegistry } from './agents.ts';
import type { BrowserWait } from './browser/waits.ts';
import { now, type Db } from './db.ts';
import { engineChain, walkEngines, type EngineGate } from './engines.ts';
import type { EventStore } from './events.ts';
import type { ExecutionBackend, ExecutionResult } from './execution/backend.ts';
import type { McpService } from './mcp.ts';
import type { ProjectLeadService } from './projectLead.ts';
import type { ProjectRegistry } from './projects.ts';
import type { ProviderHealthService } from './providerHealth.ts';
import type { ProviderMonitor } from './providerMonitor.ts';
import type { ConversationService, TimelineEntry } from './conversation.ts';
import type { WorkItemStore } from './workItems.ts';
import { data } from './workflow/prompts.ts';
import { extractJson } from './workflow/reviews.ts';

interface Dependencies {
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  projectLead: Pick<ProjectLeadService, 'get'>;
  agents: AgentRegistry;
  workItems: WorkItemStore;
  backend: ExecutionBackend;
  engines: EngineGate;
  providers: ProviderHealthService;
  monitor: ProviderMonitor;
  mcp?: McpService;
  timeline: (workItemId: string) => TimelineEntry[];
  apply: ConversationService['apply'];
  waits?: (projectId: string) => BrowserWait[];
}

const ACTOR = 'orchestrator';
const TURN_SECONDS = 180;
const THREAD_ENTRIES = 15;
const RECOVER_DAYS = 7;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

const verdict = z.object({ intent: z.enum(['answer', 'change', 'stop']), reply: z.string().trim().min(1) });
/** The answer's two parts. An answer in another shape is shown as it is and changes nothing. */
function read(text: string): z.infer<typeof verdict> {
  const parsed = verdict.safeParse(extractJson(text));
  return parsed.success ? parsed.data : { intent: 'answer', reply: text };
}

/** What the system did with each kind of message, for the answering agent. */
const EFFECT: Record<string, string> = {
  comment: 'noted: the working agents read it at their next step',
  change_request: 'a change request: the current phase starts again with it as a requested change',
  stop: 'an urgent stop: the run is paused until the person resumes it',
};

export class TaskReplyService {
  private readonly running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly d: Dependencies;
  constructor(deps: Dependencies) { this.d = deps; }

  /** A person wrote in the task's thread: answer every message since the last answer, replacing one being written. */
  request(workItemId: string): void {
    const previous = this.running.get(workItemId);
    previous?.controller.abort();
    const controller = new AbortController();
    const done = (previous?.done ?? Promise.resolve()).then(() => this.answer(workItemId, controller.signal)).catch(() => undefined)
      .finally(() => { if (this.running.get(workItemId)?.controller === controller) this.running.delete(workItemId); });
    this.running.set(workItemId, { controller, done });
  }

  /**
   * At start: a person's message on an open task that no answer or failure notice followed (written before
   * answers existed, or while the runtime was down) gets its answer now. A week bounds it, so an old thread
   * does not wake up with an answer nobody waits for.
   */
  recover(): void {
    const since = new Date(Date.now() - RECOVER_DAYS * 86_400_000).toISOString();
    const rows = this.d.db.prepare(`SELECT w.id FROM work_items w WHERE w.state NOT IN ('done', 'cancelled')
      AND EXISTS (SELECT 1 FROM comments c WHERE c.work_item_id = w.id AND c.generated = 0 AND c.created_at > ?
        AND c.created_at > COALESCE((SELECT MAX(a.created_at) FROM comments a WHERE a.work_item_id = w.id AND a.generated = 1 AND a.author IN (SELECT id FROM agents)), '')
        AND c.created_at > COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.type = 'comment.reply_failed' AND json_extract(e.payload, '$.workItemId') = w.id), ''))`)
      .all(since) as Array<{ id: string }>;
    for (const row of rows) this.request(row.id);
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.done));
  }

  stop(): void {
    for (const r of this.running.values()) r.controller.abort();
  }

  /** The agent leading the task's latest work, else the project lead. */
  private responder(projectId: string, workItemId: string): Agent | null {
    const led = this.d.db.prepare(`SELECT a.lead_agent_id AS id FROM phase_attempts a JOIN runs r ON r.id = a.run_id
      WHERE r.work_item_id = ? AND a.lead_agent_id IS NOT NULL ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`).get(workItemId) as { id: string } | undefined;
    for (const id of [led?.id, this.d.projectLead.get(projectId).policy.agentId]) {
      if (!id) continue;
      try {
        return this.d.agents.get(id);
      } catch { /* a removed agent answers nothing */ }
    }
    return null;
  }

  private async answer(workItemId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.d.db.isOpen) return;
    const item = this.d.workItems.get(workItemId);
    const fail = (cause: string, agentId: string | null = null) => {
      if (!signal.aborted && this.d.db.isOpen) this.d.events.append({ projectId: item.projectId, type: 'comment.reply_failed', payload: { workItemId, agentId, cause }, actor: ACTOR });
    };
    const responder = this.responder(item.projectId, workItemId);
    if (!responder) return fail('no_agent');
    // As this machine can run it: on a machine without the CLIs it names, it answers on the one the machine has.
    const agent = this.d.engines.onMachine(responder);
    // The person's messages since the last answer an agent gave in the thread.
    const pending = this.d.db.prepare(`SELECT id, author, kind, body FROM comments WHERE work_item_id = ? AND generated = 0
      AND created_at > COALESCE((SELECT MAX(created_at) FROM comments WHERE work_item_id = ? AND generated = 1 AND author IN (SELECT id FROM agents)), '')
      ORDER BY created_at, rowid`).all(workItemId, workItemId) as Array<{ id: string; author: string; kind: string; body: string }>;
    if (!pending.length) return;
    const run = this.d.db.prepare('SELECT state, phases, current_phase_index FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(workItemId) as { state: string; phases: string; current_phase_index: number } | undefined;
    const asks = (this.d.waits?.(item.projectId) ?? []).filter((w) => w.owner.type === 'work_item' && w.owner.workItemId === workItemId);
    const thread = this.d.timeline(workItemId).filter((e) => e.kind !== 'image').slice(-THREAD_ENTRIES)
      .map((e) => `[${e.at}] ${e.author} (${e.kind}${e.title ? `: ${e.title}` : ''}): ${clip(e.body, 800)}`);
    const prompt = [
      `You are ${agent.name}, ${agent.role}, on the team working on this task. The person who owns the task just wrote to the team in the task's thread. Answer them now, in that thread.`,
      data('TASK', JSON.stringify({ title: item.title, description: clip(item.description, 3000), acceptance: item.acceptance, state: item.state })),
      data('RUN', run ? JSON.stringify({ state: run.state, phases: JSON.parse(run.phases), currentPhase: (JSON.parse(run.phases) as string[])[run.current_phase_index] ?? null }) : 'No run has started for this task.'),
      ...(asks.length ? [data('WHAT THE AGENTS ARE WAITING FOR FROM THE PERSON RIGHT NOW', asks.map((w) => `${w.agentName}: ${w.reason}`).join('\n'))] : []),
      data('RECENT THREAD, OLDEST FIRST', thread.join('\n') || '(empty)'),
      data('THE PERSON\'S MESSAGES TO ANSWER, OLDEST FIRST', pending.map((p) => `(${EFFECT[p.kind] ?? p.kind}) ${p.body}`).join('\n')),
      [
        'Answer in the language the person wrote in, in plain words a non-developer follows, at most about 150 words.',
        'Answer what they asked directly. When they ask what they have to do or why: say exactly what is needed from them and why, or say plainly that nothing is. A step an agent can do itself (starting the app, clicking through it, reading results, checking the work) is not theirs to do: say so.',
        'Decide what the messages marked "noted" ask for, by their meaning in any language. "change": the work of this task must be done differently or something added to it; the system then starts the current phase again with these messages, so what that phase did so far is redone. "stop": they want the work to halt now; the system pauses the run. "answer": everything else, including questions, remarks, information, thanks, and a message you are unsure about. A note in brackets other than "noted" means the system already acted.',
        'Say what the team does with their message. With "change" or "stop" the system adds a sentence saying what it did, so do not say that yourself. Do not promise anything beyond that, and do not invent progress, results or dates: state only what the task, the run and the thread show.',
        'This is read-only: you may read the repository to answer, but change nothing and start nothing. No code, file paths or commands in the answer.',
        'Answer with JSON only, in this shape: {"intent": "answer" | "change" | "stop", "reply": "the answer text"}.',
      ].join('\n'),
    ].join('\n\n');
    const cwd = this.d.projects.get(item.projectId).repoPath;
    let walk;
    try {
      walk = await walkEngines({ gate: this.d.engines, providers: this.d.providers }, agent, engineChain(agent), {
        pinned: agent.modelSelection === 'manual',
        prepare: async (runsAs) => {
          const mcp = this.d.mcp ? await this.d.mcp.forDecision(runsAs.provider, cwd) : undefined;
          return async (model, effort): Promise<ExecutionResult> => {
            const release = await this.d.monitor.acquire(runsAs.provider, signal, { returnIfUnavailable: true });
            if (!release) return { ok: false, processStarted: false, exitCode: null, cancelled: false, timedOut: false, quota: [], errorClass: 'quota_exhausted', durationMs: 0, log: '' };
            try {
              const result = await this.d.backend.run({ agent: runsAs, model, effort, mode: 'read_only', cwd, prompt, role: 'lead', phase: 'chat',
                signal, ...(mcp ? { mcp } : {}), webSearch: false, turnTimeoutSec: TURN_SECONDS });
              this.d.monitor.recordQuota(result.quota, null);
              this.d.monitor.recordOutcome(runsAs.provider, { ok: result.ok, cancelled: result.cancelled || signal.aborted, errorClass: result.errorClass }, agent.id);
              return result;
            } finally { release(); }
          };
        },
      });
    } catch {
      return fail('failed', agent.id);
    }
    if (signal.aborted || !this.d.db.isOpen) return;
    const answered = walk.ok ? (walk.result?.answer ?? '').trim() : '';
    if (!answered) return fail(walk.ok ? 'empty' : 'failed', agent.id);
    const { intent, reply } = read(answered);
    let text = clip(reply, 4000);
    const unapplied = pending.filter((p) => p.kind === 'comment');
    if (intent !== 'answer' && unapplied.length) {
      try {
        text += `\n\n${this.d.apply(workItemId, unapplied.map((p) => p.id), intent === 'stop' ? 'stop' : 'change_request', unapplied.at(-1)!.author)}`;
      } catch {
        return fail('failed', agent.id);
      }
    }
    const by = walk.runsAs ?? agent;
    const id = randomUUID();
    this.d.db.prepare('INSERT INTO comments (id, project_id, work_item_id, author, kind, body, generated, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
      .run(id, item.projectId, workItemId, by.system ? agent.id : by.id, 'comment', text, now());
    this.d.events.append({ projectId: item.projectId, type: 'comment.answered', payload: { commentId: id, workItemId, agentId: agent.id }, actor: agent.id });
  }
}
