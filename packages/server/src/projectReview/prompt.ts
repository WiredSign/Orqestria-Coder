/** The project lead's review turn: one prompt, one `orqestria-project-review` block (model input, so English). */
import { z } from 'zod';
import { OWNER_FIELDS } from '../workflow/expertMcp.ts';
import type { BlockShape } from '../workflow/blockRetry.ts';
import { data } from '../workflow/prompts.ts';

export const REVIEW_FENCE = 'orqestria-project-review';
export const MAX_FINDINGS = 5;
export const MAX_JOURNEYS = 3;
/** How many ideas one review may have built; the team finishes these before more are chosen. */
export const MAX_BUILDS = 2;

const VERDICTS = ['on_track', 'at_risk', 'off_track'] as const;
const KINDS = ['missing', 'drifted', 'unusable', 'heading_wrong'] as const;
const IMPACTS = ['blocks_goal', 'hurts_goal'] as const;
const NEXT = ['fix', 'add_part', 'ask_owner'] as const;
const RECORDS = ['criterion', 'work_item', 'document'] as const;
const DECISIONS = ['build', 'later', 'reject', 'ask'] as const;

const text = (max: number) => z.string().trim().min(1).max(max);
const evidence = z.discriminatedUnion('type', [
  z.object({ type: z.literal('file'), path: text(400) }),
  z.object({ type: z.enum(RECORDS), id: text(80) }),
]);
const ownerField = z.enum([...OWNER_FIELDS, 'none']);

const answerSchema = z.object({
  verdict: z.enum(VERDICTS),
  summary: text(600),
  previous: z.array(z.object({ findingId: text(80), state: z.enum(['still_open', 'resolved']), evidence: z.array(evidence).max(10).default([]) })).max(60).default([]),
  findings: z.array(z.object({
    kind: z.enum(KINDS),
    impact: z.enum(IMPACTS),
    title: text(120), what: text(1000), consequence: text(600),
    evidence: z.array(evidence).min(1).max(10),
    roadmapItemId: z.string().max(80).nullish().transform((v) => v || null),
    sameAs: z.string().max(80).nullish().transform((v) => v || null),
    certainty: z.enum(['certain', 'unsure']),
    next: z.enum(NEXT),
    ownerField,
    question: z.string().trim().max(600).nullish().transform((v) => v || null),
    options: z.array(text(200)).max(3).default([]),
    asIs: z.number().int().min(0).max(2).nullish().transform((v) => v ?? null),
    journey: z.string().trim().max(160).nullish().transform((v) => v || null),
  }).refine((f) => (f.certainty === 'certain' && f.next !== 'ask_owner') || (f.question && f.options.length >= 2), { message: 'an unsure finding and "ask_owner" need a question with 2 or 3 options' })).max(MAX_FINDINGS),
  journeys: z.array(z.object({ title: text(160), check: z.record(z.string(), z.unknown()) })).max(MAX_JOURNEYS).default([]),
  ideas: z.array(z.object({
    id: text(80), decision: z.enum(DECISIONS), value: z.number().int().min(1).max(5),
    effort: z.enum(['small', 'medium', 'large']), confidence: z.enum(['low', 'medium', 'high']), reason: text(500), against: text(500), ownerField,
  })).max(100).default([]),
});
export type ReviewAnswer = z.infer<typeof answerSchema>;

export const REVIEW_BLOCK: BlockShape = {
  fence: REVIEW_FENCE,
  example: JSON.stringify({
    verdict: 'at_risk', summary: 'The main path works, but a finished report cannot leave the app.', previous: [{ findingId: 'id from EARLIER FINDINGS', state: 'still_open', evidence: [] }],
    findings: [{ kind: 'missing', impact: 'blocks_goal', title: 'A report cannot be sent on', what: 'The report page shows the numbers but has no way out of the app.', consequence: 'The person retypes it for the accountant.',
      evidence: [{ type: 'file', path: 'src/report.ts' }], roadmapItemId: null, sameAs: null, certainty: 'certain', next: 'fix', ownerField: 'none', question: null, options: [], asIs: null, journey: null }],
    journeys: [], ideas: [{ id: 'id from IDEAS OF THE TEAM', decision: 'later', value: 3, effort: 'medium', confidence: 'medium', reason: 'Useful each month, but only once reports can be sent.', against: 'Nobody has asked for it and the export comes first.', ownerField: 'none' }],
  }),
};

/** The block of an answer, or what is wrong with it for the retry. */
export function parseReview(answer: string): { value: ReviewAnswer } | { problem: string } {
  const match = new RegExp('```' + REVIEW_FENCE + '[ \\t]*\\n([\\s\\S]*?)```').exec(answer);
  if (!match) return { problem: 'there was none' };
  let raw: unknown;
  try { raw = JSON.parse(match[1]!); } catch { return { problem: 'its JSON does not parse' }; }
  const parsed = answerSchema.safeParse(raw);
  if (parsed.success) return { value: parsed.data };
  const issue = parsed.error.issues[0];
  return { problem: `it does not have the shape of the example (${issue?.path.join('.') || 'the object'}: ${issue?.message ?? ''})` };
}

const IDEA_RULES = [
  'IDEAS OF THE TEAM are proposals of your teammates. You are the product owner: grade every one of them, critically, and decide. Teammates argue for their idea; you decide what the product needs.',
  '- Judge what the person using the product gets: who meets the problem, how often, how much it hurts, what they do today instead. Then how directly it serves the goal and the first release, and what it delays.',
  '- Check in the repository and the Roadmap whether the product already has it, or is getting it. If so, reject it and say where.',
  '- "against": write the strongest reason not to build it, honestly. If you cannot answer that reason, the decision is not "build".',
  '- "value" is 1 (hardly anyone would notice) to 5 (the goal depends on it). "confidence" is how sure the facts here make you, not how nice the idea sounds; without a fact about the users it is "low" or "medium".',
  '- "effort": small (one short task), medium, large (several parts).',
  `- Decide "build" for at most ${MAX_BUILDS}, only when it is clearly worth more than everything else open, its value is at least 4 and no blocking finding or planned part should come first. Zero is a normal answer. Two ideas for the same thing: build the better one, reject the other.`,
  '- "later": good, but something comes first; name what. "reject": wrong product, duplicate, or not worth its cost; say which. "ask": only when the decision belongs to the person (money, legal, personal data, a new direction of the product).',
  '- "reason" is one or two sentences for the person, in plain words.',
].join('\n');

export function reviewPrompt(input: { project: string; language: string; snapshot: string; ideas: string | null }): string {
  return [
    `You are the project lead and product owner of the software project "${input.project}". Step back from the daily tasks. Read the repository in the current folder (read-only: change nothing, run nothing) together with the facts below.`,
    [
      'Measure the whole project against its goal. Answer three questions: what is missing for the goal, what has moved away from it, and what will not be usable if the next work goes on like this.',
      `Report at most ${MAX_FINDINGS} findings, the most harmful first. Reporting none is a good answer. Leave out code style, general advice and anything you cannot point to.`,
      'Say "certain" only when the goal, an acceptance criterion or an earlier decision of the person states what is right, and there is one right direction for the fix.',
      'When you are not sure, do not guess: say "unsure" and ask. You are not sure when the behaviour may be intended, when the sources contradict each other, or when different fixes would give the person a different product.',
      'Ask in plain words about what the product should do, with 2 or 3 options, your recommendation first. Never ask how to build it: the team decides that. "asIs": the index of the option that leaves the product as it is now, or null.',
      'Read EARLIER FINDINGS first. Say for each open one in "previous" whether it is still open; "resolved" needs evidence. When a finding is an earlier one in other words, name it in "sameAs". Do not bring back what the person dismissed unless its evidence changed.',
      'Work that is planned in the Roadmap and not started yet is not missing. Work in progress is not a finding.',
      '"next": "fix" when something promised does not work or does not do what it should, "add_part" when the goal needs a part nobody planned, "ask_owner" when the person must decide. "ownerField": the business field of the person the fix touches, else "none".',
      'Look also for behaviour the product settled silently: the goal and the decisions say nothing about it, and the person using the product would notice it. Ask about the one or two that matter most; do not call them certain.',
      'Evidence is a file path in the repository, or the id of a criterion, work item or document listed below. At least one for each finding; an invented one discards the finding.',
    ].join('\n'),
    [
      `"journeys": at most ${MAX_JOURNEYS} of the product's most important paths, as a user walks them from start to a result they came for. They are run on the merged app, so take labels, routes and commands from the repository. "check" is one of:`,
      '{"kind":"browser","effect":"local","login":true,"steps":[{"goto":"/"},{"fill":"Label","value":"text"},{"click":"Label"},{"expectText":"text that proves the result"}]} (other steps: select+option, check, press, reload, expectNoText, expectUrl; "login" only when it needs a signed-in user),',
      '{"kind":"api","effect":"local","requests":[{"method":"GET","path":"/api/x","expectStatus":200}]}, or {"kind":"command","argv":["program","arg"],"expectExit":0,"expectStdout":"text"}. "effect" is "none" or "local"; leave out a path that sends, pays or calls another service. Answer [] when the product has no path that can be walked yet. A finding of kind "unusable" names in "journey" the title of the journey that would prove it, when there is one. When an earlier finding names a journey, include that journey again with the same title.',
    ].join('\n'),
    input.snapshot,
    ...(input.ideas ? [IDEA_RULES, data('IDEAS OF THE TEAM', input.ideas)] : []),
    `Write every title, summary, question, option and reason in ${input.language}, for a person who is not a developer: short, concrete, no file names or technical terms outside "evidence".`,
    [
      'Use exactly these values, never others or translated ones:',
      ...Object.entries({ verdict: VERDICTS, kind: KINDS, impact: IMPACTS, certainty: ['certain', 'unsure'], next: NEXT, ownerField: [...OWNER_FIELDS, 'none'], 'evidence type': ['file (with "path")', ...RECORDS.map((record) => `${record} (with "id")`)], 'previous state': ['still_open', 'resolved'], decision: DECISIONS, effort: ['small', 'medium', 'large'], confidence: ['low', 'medium', 'high'] }).map(([field, values]) => `- ${field}: ${values.join(', ')}`),
      '"kind": missing = the goal needs it and it is not there; drifted = it works, but moved away from the goal or a decision; unusable = a person cannot get to the result; heading_wrong = the next planned work leads away from the goal.',
    ].join('\n'),
    `End your answer with the block, in this shape:\n\`\`\`${REVIEW_FENCE}\n${REVIEW_BLOCK.example}\n\`\`\``,
  ].join('\n\n');
}
