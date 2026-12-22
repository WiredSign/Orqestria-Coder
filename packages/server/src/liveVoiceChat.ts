/** Voice is an input/output surface of the existing Agent Hub, not a second execution engine. */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { Autonomy, WorkMode } from './chatTasks.ts';
import type { Runtime } from './runtime.ts';
import { DomainError } from './errors.ts';

type VoiceChatInput = { projectId: string; conversationId?: string; agentId: string | null; autonomy?: Autonomy; workMode?: WorkMode; actor: string };
export class LiveVoiceChat {
  private readonly runtime: Pick<Runtime, 'chat' | 'projects'>;
  private readonly input: VoiceChatInput;
  conversationId: string | undefined;
  readonly history: Array<{ role: 'user' | 'assistant'; text: string }>;
  private readonly seen = new Set<string>();
  private readonly waitingSeen = new Set<string>();
  private readonly queued: string[] = [];
  private readonly feedback: string[] = [];
  private starting = false;
  private closed = false;
  constructor(runtime: Pick<Runtime, 'chat' | 'projects'>, input: VoiceChatInput) {
    this.runtime = runtime; this.input = input;
    this.conversationId = input.conversationId;
    if (input.conversationId && runtime.chat.conversation(input.conversationId).projectId !== input.projectId) throw new DomainError('not_found', m.srv_chat_conversation_not_found());
    if (input.conversationId) {
      for (const message of runtime.chat.messages(input.conversationId)) {
        if (!['running', 'waiting'].includes(message.status)) this.seen.add(message.id);
        else if (message.status === 'waiting') this.waitingSeen.add(message.id);
      }
    }
    this.history = input.conversationId ? runtime.chat.messages(input.conversationId)
      .filter(message => message.status === 'done' && (message.role === 'user' || message.role === 'assistant'))
      .slice(-12).map(message => ({ role: message.role as 'user' | 'assistant', text: message.content.slice(0, 1500) })) : [];
  }
  record(id: string, role: 'user' | 'assistant', text: string, execute = true): void {
    if (this.closed) return;
    const stored = this.runtime.chat.recordVoice(this.input.projectId, { id, conversationId: this.conversationId, agentId: this.input.agentId, role, text }, this.input.actor);
    this.conversationId = stored.conversation.id; this.seen.add(stored.message.id);
    if (role === 'user' && execute) { this.queued.push(stored.message.id); void this.drain(); }
  }
  /** Called with the session heartbeat. Completed work is already durable even if voice disconnects. */
  poll(): string[] {
    if (this.closed) return [];
    if (this.conversationId) {
      const all = this.runtime.chat.messages(this.conversationId);
      const waiting = all.filter(message => message.role === 'assistant' && message.status === 'waiting' && !this.seen.has(message.id) && !this.waitingSeen.has(message.id));
      for (const message of waiting) this.waitingSeen.add(message.id);
      const updates = all.filter(message => message.role === 'assistant' && !this.seen.has(message.id) && !['running', 'waiting'].includes(message.status));
      for (const message of updates) { this.seen.add(message.id); this.waitingSeen.delete(message.id); }
      const requestFor = (replyId: string) => {
        const idx = all.findIndex(item => item.id === replyId);
        for (let i = idx - 1; i >= 0; i--) {
          const candidate = all[i]!;
          if (candidate.role === 'user' && candidate.kind === 'message') {
            return { userMessageId: candidate.id, request: candidate.content.slice(0, 240) };
          }
        }
        return {};
      };
      const batch = [
        ...waiting.map(message => ({ ...requestFor(message.id), status: message.status, queued: Boolean(message.queued), waitProviders: message.waitProviders, waitUntil: message.waitUntil, provider: message.provider, model: message.model, messageId: message.id })),
        ...updates.map(message => ({ ...requestFor(message.id), status: message.status, content: message.content, error: message.error, failure: message.failure, provider: message.provider, model: message.model, note: message.note, taskId: message.taskId, messageId: message.id })),
      ];
      if (batch.length) this.feedback.push(JSON.stringify(batch.slice(-6)));
    }
    void this.drain();
    return this.feedback.splice(0);
  }
  private async drain(): Promise<void> {
    if (this.starting || !this.queued.length || !this.conversationId) return;
    this.starting = true;
    try {
      while (this.queued.length && this.conversationId) {
        const userMessageId = this.queued.shift()!;
        try {
          await this.runtime.chat.sendVoice(this.input.projectId, { conversationId: this.conversationId, userMessageId, agentId: this.input.agentId, autonomy: this.input.autonomy, workMode: this.input.workMode }, this.input.actor);
        } catch (error) {
          const text = error instanceof DomainError ? error.message : m.live_poc_execution_failed();
          try { const saved = this.runtime.chat.recordVoice(this.input.projectId, { id: randomUUID(), conversationId: this.conversationId, agentId: this.input.agentId, role: 'assistant', text }, this.input.actor); this.seen.add(saved.message.id); } catch { /* The failure is still returned to the active voice session. */ }
          this.feedback.push(JSON.stringify({ status: 'failed', content: text }));
        }
      }
    } finally { this.starting = false; }
  }
  close(): void {
    this.closed = true;
    void this.drain();
  }
}
