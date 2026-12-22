/**
 * A lead's direct question to a teammate. A lead that needs a specialist's answer ends its reply
 * with one `orqestria-question` block and stops; the run blocks (blockReasons.ts `lead_question`),
 * the Agent Hub lets the named teammate answer, and the answer comes back to the lead's next
 * attempt as a note. Without the Hub, the person answers from the board as they answer any block.
 */
import { EXPERT_CONTEXT_LEVELS, type ExpertContextLevel } from './expertContext.ts';
import { OWNER_FIELDS, personChoicesSchema, type OwnerField, type PersonChoice } from './expertMcp.ts';
import type { BlockShape } from './blockRetry.ts';

export const LEAD_QUESTION_FENCE = 'orqestria-question';
/** The block as the lead prompt and the retry show it (blockRetry.ts). */
export const LEAD_QUESTION_BLOCK: BlockShape = { fence: LEAD_QUESTION_FENCE, example: '{"agent": "Name", "question": "One clear question", "questionId": "short-id"}' };

/** How many questions a run's leads may ask its teammates; the next one goes to the person. */
export const MAX_LEAD_QUESTIONS = 2;

export interface LeadQuestion {
  contextLevel?: ExpertContextLevel;
  context?: string;
  role?: 'draft' | 'spec' | 'opinion' | 'unblock';
  class?: 'technical' | 'owner';
  /** For an owner question, the business field the lead files it under (levels.ts). */
  ownerField?: OwnerField;
  /** For an owner question, why the decision matters to the person, in the lead's words for them. */
  matters?: string;
  /** For an owner question, the answers the person picks from, as the lead wrote them for the person; one is the lead's own pick. */
  choices?: PersonChoice[];
  agent: string;
  question: string;
  /** The question's stable id (kebab-case): when the project decided it already, the record answers it at once. */
  questionId?: string;
}

const QUESTION_ID = /^[a-z0-9][a-z0-9-]{2,79}$/;

// Trimmed again after the cut: the expert record trims, and its binding compares the two texts as they are.
const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max).trim() : '');

/** The last `orqestria-question` block of a lead's answer; null when there is none or it is malformed. */
export function extractLeadQuestion(answer: string): LeadQuestion | null {
  const fence = new RegExp(`\`\`\`${LEAD_QUESTION_FENCE}[ \\t]*\\n([\\s\\S]*?)\`\`\``, 'g');
  const last = [...answer.matchAll(fence)].at(-1);
  if (!last) return null;
  let json: unknown;
  try {
    json = JSON.parse(last[1]!);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const v = json as Record<string, unknown>;
  const agent = text(v.agent, 100);
  const question = text(v.question, 1000);
  const questionId = text(v.questionId, 80);
  if (v.contextLevel !== undefined && !EXPERT_CONTEXT_LEVELS.includes(v.contextLevel as ExpertContextLevel)) return null;
  if (v.context !== undefined && (typeof v.context !== 'string' || v.context.length > 24_000)) return null;
  const context = text(v.context, 24_000);
  if (v.contextLevel === 'question' && context) return null;
  // The person answers an owner question by picking one of the lead's answers, told what is at stake (expertMcp.ts personChoicesSchema).
  const choices = personChoicesSchema.safeParse(v.choices);
  const matters = text(v.matters, 300);
  if (v.class === 'owner' && (!choices.success || !matters)) return null;
  return agent && question ? { agent, question, ...(v.contextLevel ? { contextLevel: v.contextLevel as ExpertContextLevel } : {}), ...(context ? { context } : {}), ...(QUESTION_ID.test(questionId) ? { questionId } : {}),
    ...(['draft','spec','opinion','unblock'].includes(String(v.role)) ? {role:v.role as LeadQuestion['role']} : {}),
    ...(v.class === 'technical' || v.class === 'owner' ? {class:v.class} : {}),
    ...(OWNER_FIELDS.includes(v.ownerField as OwnerField) ? {ownerField:v.ownerField as OwnerField} : {}),
    ...(v.class === 'owner' && choices.success ? {matters,choices:choices.data} : {}) } : null;
}

/** How a lead asks a teammate, and whom it may ask; for the lead prompt of a step that can wait for the answer. */
export function leadQuestionLines(teammates: string[]): string {
  return [
    `When you need a specialist's answer before you can go on, do not guess: end your reply with exactly one fenced block \`\`\`${LEAD_QUESTION_FENCE} holding ${LEAD_QUESTION_BLOCK.example}, close it with \`\`\` and stop there; name one teammate whose role covers the question. The answer comes back to you in your next attempt as a note.`,
    'Give the question a "questionId" (kebab-case). Reuse the Id of a decided point when it is the same question: the record answers it at once, with no teammate run.',
    `Teammates: ${teammates.join(', ')}.`,
  ].join('\n');
}
