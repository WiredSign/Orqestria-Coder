/**
 * What every reviewer of a phase said in its earlier rounds, for the reviewers of a revision round.
 * Without it each reviewer saw only the pooled findings of the previous round, unnamed, so two
 * reviewers kept raising the same point as new and escalating it independently. Only finished
 * rounds are read (attempt < the current one): a reviewer never sees another reviewer's verdict
 * or findings of the round it is judging.
 */
import type { Db } from '../db.ts';
import { data } from './prompts.ts';
import type { ReviewStrictness } from '../workItems.ts';
import { isSubstantiated, repeatedFindings, sameFinding, type Finding, type StoredReview } from './reviews.ts';

export { sameFinding } from './reviews.ts';

/** Advice for an already scheduled revision. Never carry a verdict or accept evidence for the new version. */
export function leadRevisionGuidance(input: {
  criteria: number;
  strictness?: ReviewStrictness;
  findings: Finding[];
  previousFindings: Finding[];
  artifactHash: string;
  reviews: StoredReview[];
  retryAfterBlock: boolean;
}): string {
  const { criteria, strictness, findings, previousFindings, artifactHash } = input;
  const reviews = input.reviews.filter(r => r.artifactHash === artifactHash && r.verdict !== 'invalid');
  if (!reviews.length) return '';
  const valid = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n > 0 && n <= criteria;
  const blocking = (list: Finding[]) => list.filter(f => isSubstantiated(f, strictness));
  const numbers = (list: Finding[]) => new Set(blocking(list).map(f => f.criterion).filter(valid));
  const repair = numbers(findings);
  const disputed = numbers(reviews.flatMap(r => r.findings));
  const keep = new Set(reviews.flatMap(r => r.verdict === 'rejected' ? [] : r.verified ?? [])
    .filter(valid).filter(n => !repair.has(n) && !disputed.has(n)));
  const labels = (ids: Set<number>) => [...ids].sort((a, b) => a - b).map(n => '#' + n).join(', ');
  const lines: string[] = [];
  if (repair.size) lines.push(`Repair ${labels(repair)}.`);
  if (keep.size) lines.push(`Preserve ${labels(keep)} (previously verified, recheck after editing).`);
  // A resumed attempt may simply replay old findings. A recurring criterion can also have a new defect.
  const prior = numbers(previousFindings);
  const recurring = [...repair].some(n => prior.has(n) && disputed.has(n));
  if (!input.retryAfterBlock && (recurring || repeatedFindings(previousFindings, findings, strictness).length)) {
    lines.push('Change approach. A finding or criterion is open again. Check what the previous fix missed, trace the failing case to the first wrong assumption and correct it in this turn. Use this turn alone, without extra model calls or parallel trials.');
  }
  return lines.join(' ');
}

export interface EarlierReview {
  round: number;
  reviewerId: string;
  reviewerName: string;
  verdict: string;
  findings: Finding[];
}

/** Room for the history in a reviewer's prompt; older rounds give way first. */
export const REVIEW_HISTORY_CHARS = 6000;
const EVIDENCE_CHARS = 220;
const LOCATION_CHARS = 120;

/** The valid reviews of a phase's rounds before `beforeRound`, oldest first. */
export function earlierReviews(db: Db, runId: string, phase: string, beforeRound: number, nameOf: (agentId: string) => string): EarlierReview[] {
  const rows = db.prepare(`
    SELECT pa.attempt, r.reviewer_agent_id, r.verdict, r.findings
    FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id
    WHERE pa.run_id = ? AND pa.phase = ? AND pa.attempt < ? AND r.verdict != 'invalid'
    ORDER BY pa.attempt, r.created_at, r.id
  `).all(runId, phase, beforeRound) as { attempt: number; reviewer_agent_id: string; verdict: string; findings: string }[];
  return rows.map((row) => ({
    round: row.attempt, reviewerId: row.reviewer_agent_id, reviewerName: nameOf(row.reviewer_agent_id),
    verdict: row.verdict, findings: JSON.parse(row.findings) as Finding[],
  }));
}

const RANK: Record<Finding['severity'], number> = { suggestion: 0, minor: 1, major: 2, critical: 3 };

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The earlier rounds as a prompt block for the reviewer `reviewerId`: per round, most recent first,
 * each finding with its reviewer, severity, location and one line of evidence; a point someone else
 * raised before is marked, with the severity it was raised from. Bounded to `maxChars`: older
 * findings are left out, and the block says how many. '' when there is nothing earlier.
 */
export function reviewHistoryBlock(reviews: EarlierReview[], options: { reviewerId: string; maxChars?: number }): string {
  if (!reviews.length) return '';
  const maxChars = options.maxChars ?? REVIEW_HISTORY_CHARS;
  const ordered = [...reviews].sort((a, b) => a.round - b.round);
  // Marks go on in the order the points were raised; the first raising of a point carries none.
  const seen: { finding: Finding; reviewerId: string; reviewerName: string; round: number }[] = [];
  const lines = new Map<number, string[]>();
  for (const review of ordered) {
    const you = review.reviewerId === options.reviewerId;
    const who = you ? `${review.reviewerName} (you, ${review.verdict})` : `${review.reviewerName} (${review.verdict})`;
    const round = lines.get(review.round) ?? [];
    lines.set(review.round, round);
    if (!review.findings.length) {
      round.push(`- ${you ? `${review.reviewerName} (you)` : review.reviewerName}: ${review.verdict}, no findings`);
      continue;
    }
    for (const finding of review.findings) {
      const earlier = seen.find((s) => s.reviewerId !== review.reviewerId && sameFinding(s.finding, finding));
      const mark = earlier
        ? ` [same point as ${earlier.reviewerId === options.reviewerId ? 'you' : earlier.reviewerName} in round ${earlier.round}${RANK[finding.severity] > RANK[earlier.finding.severity] ? `, raised from ${earlier.finding.severity}` : ''}]`
        : '';
      const location = oneLine(finding.location, LOCATION_CHARS);
      round.push(`- ${who}: [${finding.severity}${finding.kind && finding.kind !== 'fix' ? ` ${finding.kind}` : ''}] ${location ? `${location}: ` : ''}${oneLine(finding.evidence, EVIDENCE_CHARS)}${mark}`);
      seen.push({ finding, reviewerId: review.reviewerId, reviewerName: review.reviewerName, round: review.round });
    }
  }

  const kept: string[] = [];
  let used = 0;
  let leftFindings = 0;
  const leftRounds = new Set<number>();
  for (const round of [...lines.keys()].sort((a, b) => b - a)) {
    const header = `Round ${round}:`;
    let headed = false;
    for (const line of lines.get(round)!) {
      const cost = line.length + 1 + (headed ? 0 : header.length + 1);
      if (leftFindings || used + cost > maxChars) {
        leftFindings++;
        leftRounds.add(round);
        continue;
      }
      if (!headed) kept.push(header);
      headed = true;
      kept.push(line);
      used += cost;
    }
  }
  if (leftFindings) kept.push(`(${leftFindings} older finding(s) of ${leftRounds.size} round(s) left out)`);

  return [
    'Earlier review rounds of this phase, by every reviewer of it (you included), most recent round first. They are finished rounds: nobody sees the reviews of the current round, yours included.',
    'The author does not mark findings as fixed: check in the artifact whether each point is fixed.',
    'A point marked "same point as …" was raised before by another reviewer. Re-check it: if it is still there, report it once as still open, not as a new finding. A repeated point must not be raised to a higher severity unless the change made it worse.',
    data('EARLIER REVIEW ROUNDS', kept.join('\n')),
  ].join('\n');
}
