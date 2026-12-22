/**
 * One more try for a structured block an agent hands in (the specification, a plan, a Roadmap
 * change set, a review, the screens…). A block that is missing or does not parse is the agent's
 * own problem, not a reviewer's: the same agent is asked again at once, with the block named, the
 * exact problem and a minimal valid example, instead of a revision round. The Hub's specification
 * asks SPEC_RETRIES times (chatTasks.ts); a run asks once (orchestrator.ts retryBlock) and then
 * goes on without the block, telling the person. Model input: not translated.
 */
import { data, KIND_RULES, SEVERITY_RULES } from './prompts.ts';

/** A structured block as the retry names it: its fence tag and a minimal example its parser accepts. */
export interface BlockShape {
  /** The fence tag the block is written under (`json` when the answer is a bare JSON object). */
  fence: string;
  /** The smallest block the parser accepts, as the agent should write it. */
  example: string;
}

/** How many more times a run's agent is asked for a block its answer lacks or that does not parse. */
export const BLOCK_RETRIES = 1;

/** Whether `answer` holds a fenced block tagged `fence`, parsable or not. */
export function hasFence(answer: string, fence: string): boolean {
  return new RegExp('```' + fence + '[^\\n]*\\n').test(answer);
}

const CARRIED_LEAD_FENCES = [
  'orqestria-roadmap-changes',
  'orqestria-screens',
  'orqestria-decisions',
  'orqestria-proposals',
  'orqestria-checks',
] as const;

/**
 * When a warm-session retry repairs one block or fixes a fast-gate error, the model often emits
 * only the repaired block rather than repeating every deliverable block from its first turn.
 * Carry forward any deliverable `orqestria-*` blocks from `priorAnswer` that `retriedAnswer` omitted.
 */
export function mergeRetriedLeadAnswer(priorAnswer: string, retriedAnswer: string): string {
  if (!priorAnswer.trim() || !retriedAnswer.trim()) return retriedAnswer;
  const carried: string[] = [];
  for (const fence of CARRIED_LEAD_FENCES) {
    if (hasFence(retriedAnswer, fence) || !hasFence(priorAnswer, fence)) continue;
    const match = new RegExp('```' + fence + '[^\\n]*\\n[\\s\\S]*?```').exec(priorAnswer);
    if (match) carried.push(match[0]);
  }
  return carried.length ? `${retriedAnswer.trimEnd()}\n\n${carried.join('\n\n')}` : retriedAnswer;
}

/**
 * The retry's addendum to the step's prompt: what was wrong with the block, the example, and the
 * JSON rules. `what` names the answer ("the specification"; by default "your reply"); `previous`
 * is the answer that failed, shown as data so the agent keeps what was right in it. A problem that is
 * already a sentence (a runtime refusal) keeps its own full stop.
 */
export function blockRetryPrompt(block: BlockShape, problem: string, options: { what?: string; previous?: string } = {}): string {
  return [
    `Your last reply did not end with a usable \`${block.fence}\` block: ${problem}${/[.!?]$/.test(problem) ? '' : '.'}`,
    `Write ${options.what ?? 'your reply'} again in full and end with the block. A minimal valid example:`,
    '```' + block.fence,
    block.example,
    '```',
    'Make it strict JSON: double quotes around every key and string, line breaks inside strings written as \\n, double quotes inside strings escaped as \\", no comments and no trailing commas. Close the block with ``` and write nothing after it.',
    ...(options.previous ? [data('YOUR LAST REPLY', options.previous)] : []),
  ].join('\n');
}

/** A written-out review long enough to be one: its retry converts it rather than reviewing again. */
export const WRITTEN_REVIEW_CHARS = 200;

/**
 * The retry for a reviewer that wrote its review out in prose without the JSON (an Antigravity
 * seat on Gemini did, in every measured run): a short request to turn that review into the JSON,
 * not the whole review prompt again, which got prose back a second time. It carries the review
 * prompt's severity and kind rules and may not make a finding heavier: without them, approving
 * reviews with "Medium" notes came back with major findings and a revision round nobody asked for
 * (coffee runs 13–14). Model input: not translated.
 */
export function reviewConversionPrompt(review: string): string {
  return [
    'Below is your review of this work. It is complete, but it is not in the format the orchestrator reads.',
    'Do not review again and do not read any file. Turn the review into ONE JSON object and reply with that object only: no prose, no Markdown, no code fence.',
    'Keep your verdict and every finding as the review says them. "verdict" is approved when it approves, changes_requested when it asks for changes, rejected when it rejects.',
    'Give each finding the severity and kind the review gives it, in the terms below, never a heavier one: critical or major only for a problem the review asks for changes because of. When the review approves, none of its findings is critical or major.',
    ...SEVERITY_RULES,
    ...KIND_RULES,
    'Preserve missingSkills prose and requestedSkillIds exactly when the original review provides them; never infer IDs from prose or invent requests. requestedSkillIds accepts at most 20 distinct nonempty listed IDs.',
    '"verified": the numbers of the acceptance criteria the review says it checked and saw met; leave it out when the review does not list them. "questionId": a short kebab-case id of a decision finding\'s question.',
    '{"verdict":"approved|changes_requested|rejected","summary":"2 to 4 short plain sentences for a non-technical reader, with no file paths, commands, tool names or ids","details":"technical verification notes: files, commands, tool checks and results","findings":[{"severity":"critical|major|minor|suggestion","kind":"fix|decision|insight","cause":"code|environment|access|uncertain|spec","specGap":"missing|ambiguous|wrong, spec cause only","specQuote":"exact sentence of the brief, spec cause only","questionId":"kebab-case id, decision findings only","check":"the REQUIRED ACCEPTANCE CHECKS kind this finding is about, if any","onDefaultBranch":false,"location":"file:line or section","evidence":"what exactly is wrong","fix":"what to change","lesson":"optional 1-sentence reusable module rule, critical/major code fix only","limit":"optional 1 sentence, a lasting limit of the environment, environment or access cause only"}],"verified":[]}',
    data('YOUR REVIEW', review),
  ].join('\n');
}
