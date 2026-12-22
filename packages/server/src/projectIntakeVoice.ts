import { m } from '@orqestria/i18n';
import type { ProjectIntake } from './projectIntake.ts';
import type { VoiceChatBridge } from './liveVoice.ts';
/** Voice shares the durable intake, but cannot create projects. */
export class ProjectIntakeVoice implements VoiceChatBridge {
  readonly conversationId = undefined;
  readonly instructions = 'No project exists yet. Every complete user utterance goes to the project preparation assistant. Briefly acknowledge it, wait for its actual result, then read the reply and choices conversationally. Never claim that a project or task was created. Creation requires the separate on-screen button. Do not run tools or execute another copy of the request. Do not ask the person to switch to text to discuss their idea.';
  readonly history: VoiceChatBridge['history'];
  private feedback: string[] = [];
  private queue: Array<{ id: string; text: string; execute: boolean }> = [];
  private active = false;
  private closed = false;
  private seen = new Set<string>();
  private readonly service: ProjectIntake;
  private readonly id: string;
  private readonly actor: string;
  private readonly locale: 'en' | 'hu' | 'de';
  constructor(service: ProjectIntake, id: string, actor: string, locale: 'en' | 'hu' | 'de') {
    this.service = service; this.id = id; this.actor = actor; this.locale = locale;
    if (!service.get(id, actor).messages.length) this.instructions += ' Introduce yourself once using this welcome, then listen: ' + m.intake_introduction({}, { locale });
    this.history = service.get(id, actor).messages.slice(-12).map(msg => ({ role: msg.role, text: msg.text.slice(0, 1500) }));
  }
  record(id: string, role: 'user' | 'assistant', text: string, execute = true): void {
    if (this.closed || role !== 'user' || this.seen.has(id)) return;
    this.seen.add(id); this.queue.push({ id, text, execute }); void this.drain();
  }
  private async drain(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      while (this.queue.length) {
        const turn = this.queue.shift()!;
        try {
          if (!turn.execute) { this.service.recordSpeech(this.id, this.actor, turn.id, turn.text); continue; }
          const result = await this.service.send(this.id, this.actor, { id: turn.id, message: turn.text, locale: this.locale });
          this.feedback.push(JSON.stringify({ reply: result.messages.at(-1)?.text, options: result.messages.at(-1)?.options, proposal: result.proposal }));
        } catch (error) { this.feedback.push(JSON.stringify({ error: error instanceof Error ? error.message : m.srv_intake_invalid() })); }
      }
    } finally { this.active = false; }
  }
  poll(): string[] { return this.feedback.splice(0); }
  close(): void { this.closed = true; /* Already spoken turns finish and remain in the intake. */ }
}
