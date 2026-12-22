/**
 * The project lead's rulings on review findings that keep a round circling (a phase's reviewers
 * ask again for the same thing after a revision, or the rounds run out). The lead the person chose
 * arbitrates, finding by finding, instead of the round repeating until the person is asked:
 * - unlisted: fix it now, as the revision prompt says;
 * - `later`: it belongs to a later step of this run, whose reviewers judge it there;
 * - `reject`: it is wrong or outside the brief, with the reason.
 * What the host keeps: a finding naming an acceptance criterion is never rejected (it may only move
 * to a later step), `later` needs a later step, every ruling names an open finding and gives a reason.
 */
import { z } from 'zod';
import type { Finding } from './reviews.ts';

export const RULING_KINDS = ['later', 'reject'] as const;
export type RulingKind = (typeof RULING_KINDS)[number];

export const rulingSchema = z.object({
  /** The open finding's number as the decision prompt lists it: F1, F2, … */
  finding: z.string().trim().regex(/^F[1-9][0-9]?$/),
  ruling: z.enum(RULING_KINDS),
  reason: z.string().trim().min(1).max(500),
}).strict();
export type Ruling = z.infer<typeof rulingSchema>;

/** A finding the lead ruled on, as later rounds see it: it is a note for them, never a block. */
export type RuledFinding = Finding & { ruled: RulingKind; reason: string };

/** The rulings the host can apply, or not ok when any one of them cannot be (the lead decides again). */
export function checkRulings(open: readonly Finding[], rulings: readonly Ruling[], where: { laterStep: boolean }): { ok: true; ruled: RuledFinding[] } | { ok: false } {
  const ruled: RuledFinding[] = [];
  for (const ruling of rulings) {
    const finding = open[Number(ruling.finding.slice(1)) - 1];
    if (!finding) return { ok: false };
    if (ruling.ruling === 'reject' && finding.criterion !== undefined) return { ok: false };
    if (ruling.ruling === 'later' && !where.laterStep) return { ok: false };
    ruled.push({ ...finding, ruled: ruling.ruling, reason: ruling.reason });
  }
  return { ok: true, ruled };
}

/** The open findings as the decision prompt numbers them, and what a ruling is. Model input: not translated. */
export function openFindingsPrompt(open: readonly Finding[], laterStep: boolean, step?: { title: string; goal: string; rubric: readonly string[] }): string {
  if (!open.length) return '';
  return [
    // The step's own mandate: a finding asking for work it excludes belongs to a later step, not to another round here.
    ...(step ? [`The circling step is "${step.title}": ${step.goal} Its rules: ${step.rubric.join('; ')}.`] : []),
    'Review findings the round circles on:',
    ...open.slice(0, 20).map((f, index) => `F${index + 1}: ${f.location ? `${f.location}: ` : ''}${f.evidence}`.slice(0, 300)),
    `You arbitrate them. A choice may carry "rulings":[{"finding":"F1","ruling":"reject","reason":"…"}]: reject = wrong or outside the brief${laterStep ? '; later = a later step of this run judges it' : ''}. Unruled findings are fixed now. A finding naming an acceptance criterion is never rejected.`,
  ].join('\n');
}
