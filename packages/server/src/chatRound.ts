/**
 * Agent Hub consult rounds (docs/superpowers/specs/2026-10-21-hub-conversation-flow-design.md, part 2).
 * A speaker that wants teammates' views ends its reply with a consult block. That reply becomes the
 * round's draft. Each teammate it names answers the speaker with a view, all at once. Then the speaker
 * writes one final answer to the person. The three are tied together by chat_messages.round.
 */
import type { ChatMessage } from './chat.ts';
import type { Autonomy } from './chatTasks.ts';
import type { FoundationRound } from './catalog/foundationChat.ts';
import type { Locale } from '@orqestria/i18n';

export const CONSULT_FENCE = 'orqestria-consult';
/** Teammates one draft may consult. */
export const MAX_ADVISORS = 2;
/** Work items a round's final answer may propose: a whole plan may need more than a reply's usual 5. */
export const MAX_FINAL_PROPOSALS = 8;

/** One teammate a draft consults, and what it asks them. */
export interface ConsultAsk {
  agentId: string;
  agent: string;
  question: string;
}

/**
 * A message's part in a round: the speaker's draft (whom it asked, the person's autonomy level, and
 * whether the person stopped the round), a teammate's view of it, or the speaker's final answer.
 */
export type ChatRound =
  | { step: 'draft'; ask: ConsultAsk[]; autonomy: Autonomy; locale?: Locale; stopped?: boolean; foundation?: FoundationRound }
  | { step: 'view'; of: string }
  | { step: 'final'; of: string };

/**
 * Splits the consult block off a reply: up to MAX_ADVISORS teammates of `team`, named in any case,
 * each once, never the speaker, each with a question. A block that is not valid JSON stays in the
 * text, as a work item block does.
 */
export function extractConsult(answer: string, team: ReadonlyArray<{ id: string; name: string }>, speakerId: string | null): { content: string; ask: ConsultAsk[] } {
  const ask: ConsultAsk[] = [];
  const fence = new RegExp(`\\n?\`\`\`${CONSULT_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`, 'g');
  const content = answer.replace(fence, (block, json: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return block;
    }
    if (!Array.isArray(parsed)) return block;
    for (const item of parsed as Array<{ agent?: unknown; question?: unknown }>) {
      const name = typeof item?.agent === 'string' ? item.agent.trim().replace(/^@/, '').toLowerCase() : '';
      const question = typeof item?.question === 'string' ? item.question.trim() : '';
      const agent = team.find((a) => a.name.toLowerCase() === name);
      if (!agent || !question || agent.id === speakerId || ask.some((a) => a.agentId === agent.id) || ask.length >= MAX_ADVISORS) continue;
      ask.push({ agentId: agent.id, agent: agent.name, question });
    }
    return '';
  });
  return { content: content.trim(), ask };
}

/** A round's messages: its draft, the views of it, and its last final answer, whatever its state. */
export function roundParts(messages: ChatMessage[], draftId: string): { draft: ChatMessage | null; views: ChatMessage[]; final: ChatMessage | null } {
  return {
    draft: messages.find((m) => m.id === draftId) ?? null,
    views: messages.filter((m) => m.round?.step === 'view' && m.round.of === draftId),
    final: messages.findLast((m) => m.round?.step === 'final' && m.round.of === draftId) ?? null,
  };
}

/**
 * What later prompts and the rolling summary see of a conversation: a round as its final answer.
 * Views never show; a draft shows only while its round has no final answer that is done.
 */
export function visibleHistory(messages: ChatMessage[]): ChatMessage[] {
  const answered = new Set(messages.filter((m) => m.round?.step === 'final' && m.status === 'done').map((m) => (m.round as { of: string }).of));
  return messages.filter((m) => m.round?.step !== 'view' && !(m.round?.step === 'draft' && answered.has(m.id)));
}
