/**
 * Independent review contract (MASTER-PRD "Orchestration"): verdict approved / changes_requested
 * / rejected; findings critical / major / minor / suggestion with location, evidence and fix.
 * Substantiated critical/major findings block; subjective preferences alone do not. An unusable
 * review never counts as approval.
 */
import { parseModelOutput } from './modelOutput.ts';
import { createHash } from 'node:crypto';
import type { ReviewStrictness, WorkItem } from '../workItems.ts';
import type { Db } from '../db.ts';
import { z } from 'zod';
import { requestedSkillIdsSchema } from '../skillIds.ts';
import type { SkillUnavailableReason } from '../skills.ts';
import type { BlockShape } from './blockRetry.ts';
import { namedTeammates } from './namedTeammates.ts';
import { BASE_REPAIR_MARKER } from '../baseCheck.ts';
import { EVIDENCE_KINDS } from './evidence.ts';

/**
 * Who can act on a finding: the lead in the work (fix), a person or the hub host choosing between
 * options the lead cannot choose (decision), or the hub as a proposal the plan did not foresee
 * (insight). A finding without one is a fix, as every finding was before 2026-10-29.
 */
export const FINDING_KINDS = ['fix', 'decision', 'insight'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * What the reviewer says causes a finding: the work itself (code), the setup around it
 * (environment), or it cannot tell (uncertain), or the brief the work was given (spec: it left the
 * point out, allowed two readings or was wrong). Only a code cause is evidence about the model that
 * wrote the work (modelSelection.ts); a spec cause teaches the brief's author (learning/lessons.ts).
 */
export const FINDING_CAUSES = ['code', 'environment', 'access', 'uncertain', 'spec'] as const;

/** What was wrong with the brief of a spec-caused finding (ISO/IEC/IEEE 29148: complete, unambiguous, correct). */
export const SPEC_GAPS = ['missing', 'ambiguous', 'wrong'] as const;
export type SpecGap = (typeof SPEC_GAPS)[number];

/** The kinds of brief an agent writes for another: a task specification, a stage document, a review finding. */
export const BRIEF_KINDS = ['task_spec', 'document', 'finding'] as const;
export type BriefKind = (typeof BRIEF_KINDS)[number];

export const findingSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor', 'suggestion']),
  kind: z.enum(FINDING_KINDS).default('fix'),
  cause: z.enum(FINDING_CAUSES).optional().catch(undefined),
  /** A spec cause: what the brief did wrong, and its exact sentence (ambiguous and wrong); the orchestrator checks the quote (specFindings.ts). */
  specGap: z.enum(SPEC_GAPS).optional().catch(undefined),
  specQuote: z.string().trim().max(1000).optional().catch(undefined),
  /** A Dynamic final finding names its original criterion, task obligation or shared execution rule. */
  criterion: z.number().int().min(1).max(100).optional(),
  requirement: z.enum(['execution_policy', 'task_description']).optional(),
  location: z.string().max(500).default(''),
  evidence: z.string().max(4000).default(''),
  fix: z.string().max(4000).default(''),
  /** A critical/major code fix finding's reusable module-level invariant (1 sentence), distilled into lessons:repo only when fixed and verified in a later round (learning/repoLessons.ts). */
  lesson: z.string().trim().min(12).max(240).optional().catch(undefined),
  /** An environment or access finding's lasting limit of the project's environment, in one sentence: a new entry of the known limits (learning/knownLimits.ts). */
  limit: z.string().trim().min(12).max(240).optional().catch(undefined),
  /** The id of the listed known limit this environment or access finding is; the program counts ids, never wording. */
  knownLimit: z.string().trim().regex(/^K\d{1,6}$/).optional().catch(undefined),
  /** The reviewer's word that the default branch has this same problem and this change did not cause it. */
  onDefaultBranch: z.boolean().optional().catch(undefined),
  /** In a revision: the number ("F1") of the previous round's blocking finding this one reports again. */
  repeats: z.string().trim().max(20).optional(),
  /** A decision finding's stable question id (kebab-case), reused from DECIDED POINTS when it is the same question, so it is settled by id before its wording. */
  questionId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{2,79}$/).optional(),
  /** The required acceptance check the finding is about (REQUIRED ACCEPTANCE CHECKS); a person check is the person's after the work, so it never blocks (parseReview). */
  check: z.enum(EVIDENCE_KINDS).optional().catch(undefined),
  /** Optional safe local argv command (`["node", "-e", "..."]`) a challenge reviewer provides to falsify a code defect in an isolated probe worktree. */
  reproductionCommand: z.array(z.string().trim().min(1).max(1000)).min(1).max(16).optional().catch(undefined),
});

export const reviewSchema = z.object({
  verdict: z.enum(['approved', 'changes_requested', 'rejected']),
  summary: z.string().max(4000).default(''),
  details: z.string().max(4000).default(''),
  findings: z.array(findingSchema).max(50).default([]),
  /** Competencies or skills the reviewer thinks the lead lacked (MASTER-PRD "Skills"). */
  requestedSkillIds: requestedSkillIdsSchema.optional(),
  missingSkills: z.array(z.string().trim().min(1).max(120)).max(10).default([]),
  /** A verify seat's: the 1-based numbers of the acceptance criteria it checked and found met; absent when it said nothing, which counts for every criterion as before. */
  verified: z.array(z.number().int().min(1).max(100)).max(100).optional(),
  /** The ids of the listed known limits the reviewer checked and saw no longer hold (learning/knownLimits.ts). */
  limitsGone: z.array(z.string().trim().regex(/^K\d{1,6}$/)).max(30).optional().catch(undefined),
});

/** kind is optional: findings stored before kinds existed, and the orchestrator's own, are fixes. */
export type Finding = Omit<z.infer<typeof findingSchema>, 'kind'> & {
  kind?: FindingKind;
  /** Reported in a revision round on a file the revision did not change and not about an earlier finding: a note, never blocking. */
  outsideChange?: true;
  /** A Dynamic final remark (minor or suggestion) that names no criterion: a note for the author, never blocking (parseDynamicReview). */
  note?: true;
  /** A fix the default branch has too, about no acceptance criterion of this work: the default branch's repair task takes it (aggregate). */
  inherited?: true;
  /** A spec cause whose quote was found in the run's inputs: which brief it came from and who wrote it (specFindings.ts); never from the model. */
  specSource?: { kind: BriefKind; author: string; path?: string };
  /** The project lead ruled on it (leadRulings.ts): a later step judges it, or it was rejected with `reason`. A note, never blocking. */
  ruled?: 'later' | 'reject';
  reason?: string;
  /** Challenge seat's code-fix claim lacked a failing reproduction probe when pre-review tests passed; downgraded to an advisory note. */
  unverifiedChallenge?: true;
  /** Host-verified reproduction probe outcome from an isolated disposable worktree. */
  verifiedReproduction?: { exitCode: number; output: string };
};
export type ReviewOutput = z.infer<typeof reviewSchema>;

export interface StoredReview {
  reviewerAgentId: string;
  provider: string;
  verdict: ReviewOutput['verdict'] | 'invalid';
  summary: string;
  findings: Finding[];
  artifactHash: string;
  missingSkills?: string[];
  requestedSkillIds?: string[];
  /** What a verify seat said it verified (workflow/evidence.ts); absent when it said nothing. */
  verified?: number[];
  /** The known limits the reviewer saw no longer hold; read when the review is stored, not kept with it. */
  limitsGone?: string[];
}

/** Requests are evidence from a particular review, never grants or permanent assignments. */
export interface ReviewCapabilityRequest {
  reviewId: string;
  attemptId: string;
  reviewerAgentId: string;
  artifactId: string;
  artifactHash: string;
  verdict: StoredReview['verdict'];
  requestedSkillIds: string[];
  sources: Array<{ skillId: string; contentHash: string | null }>;
  missingSkills: string[];
  summary: string;
}

export interface CapabilityRemediation {
  sourceAttemptId: string;
  targetAttemptId: string;
  leadAgentId: string;
  executionId?: string;
  requests: ReviewCapabilityRequest[];
  requestedSkillIds: string[];
  delivered: Array<{ skillId: string; contentHash: string }>;
  unavailable: Array<{ skillId: string; reason: SkillUnavailableReason | 'registry_unavailable' | 'source_unknown' | 'selection_omitted' }>;
  pending: Array<{ skillId: string; contentHash: string; reason: 'awaiting_dispatch' | 'body_deferred' | 'body_incomplete' }>;
}

/** Finds the JSON object in an agent's final answer (bare, or in a ```json fence). */
export function extractJson(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fence?.[1] ? [fence[1], text] : [text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    if (start === -1) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

/** Strips CLI `/goal` loop completion markers (`<!-- GOAL_COMPLETE -->`) from text shown to a person. */
export function stripGoalMarkers(text: string): string {
  return text.replace(/<!--\s*GOAL_[A-Z_]*\s*(?:-->|$)/g, '').trim(); // keyword-ok: CLI goal marker
}

/** Prose of a structured value: sentences become paragraphs, list items bullets; short machine values (enums, ids) are left out. */
function proseOf(value: unknown, bullet: boolean): string[] {
  if (typeof value === 'string') {
    const text = stripGoalMarkers(value);
    return text.length >= 20 ? [bullet ? `- ${text}` : text] : [];
  }
  if (Array.isArray(value)) return value.flatMap(v => proseOf(v, true));
  if (value && typeof value === 'object') {
    const parts = Object.values(value).flatMap(v => proseOf(v, false));
    return bullet && parts.length ? [`- ${parts.join(' ')}`] : parts;
  }
  return [];
}

/**
 * The text a person reads for an agent answer. Protocol fences belong to the host;
 * surrounding prose remains the human report. A wholly structured answer uses the
 * same prose rendering for plain JSON and named Orqestria protocol fences.
 */
export function readableAnswer(text: string): string {
  const answer = stripGoalMarkers(text);
  const blocks = [...answer.matchAll(/^```orqestria-[a-z0-9-]+[^\n]*\n([\s\S]*?)^```[ \t]*$/gm)]; // keyword-ok: reserved machine protocol fences
  let value: unknown;
  if (blocks.length) {
    let prose = answer;
    for (const block of blocks) prose = prose.replace(block[0], '');
    prose = prose.trim();
    if (prose) return prose;
    // Machine-only payloads remain in execution logs even when they have no readable prose.
    try { value = blocks.map(block => JSON.parse(block[1]!)); } catch { return ''; }
  } else {
    if (!/^(?:\{|```(?:json)?\s*\{)[\s\S]*\}\s*(?:```)?$/i.test(answer)) return answer; // keyword-ok: JSON shape of machine output
    value = extractJson(answer);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return answer;
  }
  const lines = blocks.length ? (value as unknown[]).flatMap(part => proseOf(part, false)) : proseOf(value, false);
  if (!lines.length) return blocks.length ? '' : answer;
  // Bullets of one list stay together; paragraphs are separated by a blank line.
  return lines.reduce((out, line, i) => (i === 0 ? line : `${out}${line.startsWith('- ') && lines[i - 1]?.startsWith('- ') ? '\n' : '\n\n'}${line}`), '');
}

export function parseReview(answer: string | undefined): ReviewOutput | null {
  if (!answer) return null;
  const result = parseModelOutput(reviewSchema, extractJson(answer));
  if (!result.success) return null;
  const summary = stripGoalMarkers(result.data.summary);
  const details = stripGoalMarkers(result.data.details);
  const fullSummary = details && !summary.includes(details) ? [summary, details].filter(Boolean).join('\n\n') : summary;
  // What a reviewer could not inspect is a gap the author fills, never a choice for the person (owner, 2026-11-05).
  return {
    ...result.data,
    summary: fullSummary,
    details,
    // A person check is confirmed by the person after the work (the evidence gate leaves it open for them), never waited on in it.
    findings: result.data.findings.map(finding => finding.check === 'person' ? { ...finding, note: true as const }
      : finding.cause === 'access' ? { ...finding, kind: 'fix' as const } : finding),
  };
}

/** Dynamic has one independent verifier: missing proof or an ungrounded refusal is not approval. */
export function parseDynamicReview(answer: string | undefined, criteria: number): ReviewOutput | null {
  const parsed = parseReview(answer);
  if (!parsed || !parsed.verified || parsed.verified.some(index => index > criteria)) return null;
  // A minor or suggested remark that names no criterion cannot gate the task, so it is a note for the author: the
  // reviewer's approval stands. (Before, such a remark made the whole review invalid and the seat's final check
  // "missing"; then it became an insight and polish of this task's text reached the Roadmap as product ideas.)
  // A minor decision remark too: the same reviewers once failed whole approvals with one (ugyfelkapu-letolto).
  const review = {...parsed, findings: parsed.findings.map(finding => (finding.kind === 'fix' || finding.kind === 'decision') && (finding.severity === 'minor' || finding.severity === 'suggestion')
    && !(finding.criterion && finding.criterion <= criteria) && !finding.requirement ? {...finding, note: true as const} : finding)};
  const fixes = review.findings.filter(finding => finding.kind !== 'insight' && !('note' in finding));
  if (fixes.some(finding => !finding.evidence.trim() || !finding.location.trim()
    || (!(finding.criterion && finding.criterion <= criteria) && !finding.requirement))) return null;
  if (review.verdict !== 'approved' && !review.findings.length) return null;
  // A valid review containing only proposals cannot create an additional acceptance gate.
  return !fixes.length && review.findings.length ? {...review, verdict:'approved'} : review;
}

/**
 * Dynamic: a review whose only objections are questions the record already decided approves, as one
 * with only proposals does (parseDynamicReview). The review gate already lets such a finding through
 * as a note; without this the task then stopped for a final verification "missing" from that reviewer.
 */
export function settleDecidedObjections(review: ReviewOutput, decided: string[], decidedIds: string[]): ReviewOutput {
  if (review.verdict === 'approved') return review;
  const objections = review.findings.filter((finding) => finding.kind !== 'insight' && !('note' in finding));
  return objections.length && objections.every((finding) => finding.kind === 'decision' && settled(finding, decided, decidedIds))
    ? { ...review, verdict: 'approved' } : review;
}

/**
 * Why parseDynamicReview refused an answer, said to the reviewer who must answer again (and kept for the
 * block): the general format problem when the answer is no review at all, else the one rule it broke.
 */
export function dynamicReviewProblem(answer: string | undefined, criteria: number): string {
  const review = parseReview(answer);
  if (!review) return REVIEW_PROBLEM;
  if (!review.verified) return 'it lacks "verified": the numbers of the acceptance criteria you checked and found met';
  if (review.verified.some(index => index > criteria)) return `"verified" names a criterion past the last one (the task has ${criteria})`;
  if (review.findings.some(finding => finding.kind !== 'insight' && (finding.severity === 'critical' || finding.severity === 'major') && !(finding.criterion && finding.criterion <= criteria) && !finding.requirement))
    return 'a major or critical finding names no "criterion" (a number from the task) or "requirement" (execution_policy or task_description); add one, or report it as kind "insight" if it is only a remark';
  if (review.findings.some(finding => finding.kind !== 'insight' && (!finding.evidence.trim() || !finding.location.trim()))) return 'a finding lacks its "location" or "evidence"';
  if (review.verdict !== 'approved' && !review.findings.length) return 'it asks for changes but lists no finding';
  return REVIEW_PROBLEM;
}

/** Explicit Dynamic assignments are obligations, not a pool from which one reviewer is picked. */
export function requiredDynamicReviewers(item: Pick<WorkItem, 'template' | 'type' | 'allocationMode' | 'manualReviewerIds'>): string[] {
  // Epics use the separate business-outcome gate; only their executable tasks have final-review seats.
  return item.template === 'dynamic' && item.type !== 'epic' && item.allocationMode === 'manual' ? [...new Set(item.manualReviewerIds)] : [];
}

/** Only the latest writing attempt's exact artifact can satisfy a named final check. */
export function missingDynamicReviewers(db: Db, item: WorkItem, runId: string | null): string[] {
  const required = requiredDynamicReviewers(item);
  if (!required.length || !runId) return required;
  const latest = db.prepare("SELECT id, artifact_id, lead_agent_id, state FROM phase_attempts WHERE run_id=? AND phase='dynamic' ORDER BY attempt DESC LIMIT 1").get(runId) as {id:string;artifact_id:string|null;lead_agent_id:string|null;state:string}|undefined;
  if (!latest || !['approved','complete'].includes(latest.state)) return required;
  const ownsBase = item.description.includes(BASE_REPAIR_MARKER);
  const approved = (db.prepare("SELECT r.reviewer_agent_id, r.verdict, r.findings FROM reviews r JOIN artifacts a ON a.id=? AND a.content_hash=r.artifact_hash WHERE r.attempt_id=?")
    .all(latest.artifact_id, latest.id) as Array<{reviewer_agent_id:string;verdict:string;findings:string}>)
    .filter(row => approvesThisWork({ verdict: row.verdict, findings: JSON.parse(row.findings || '[]') as Finding[] }, ownsBase));
  return required.filter(id => id === latest.lead_agent_id || !approved.some(row => row.reviewer_agent_id === id));
}

/** What the lead reads when its step reopens for those approvals: what is missing, and what the reviewers objected to. */
export function missingReviewFindings(missing: string[], reviews: StoredReview[], nameOf: (agentId: string) => string): Finding[] {
  if (!missing.length) return [];
  return [{
    severity: 'major', kind: 'fix', location: 'final review',
    evidence: `The assigned final review has no approval from: ${missing.map(nameOf).join(', ')}.`,
    fix: 'Check the result against the original acceptance criteria, settle the objections listed with this finding, and hand over the complete result again for the same review. When no file changes, your final answer is the result the reviewer reads: write all of it out, not a summary or a reference to an earlier answer.',
  }, ...reviews.filter((review) => missing.includes(review.reviewerAgentId)).flatMap((review) => review.findings.filter((finding) => finding.kind !== 'insight'))];
}

/** A review as the retry names it (blockRetry.ts): the JSON object, bare or in a json fence. */
export const REVIEW_BLOCK: BlockShape = {
  fence: 'json',
  example: '{"verdict":"approved","summary":"What was checked and what was found","findings":[]}',
};

/** Why an answer is no review, for the retry (blockRetry.ts). */
export const REVIEW_PROBLEM = 'it is not valid JSON in the required format (verdict, summary, findings)';

/**
 * Which findings block a phase, by the reviewer strictness of the work item (Agent Hub task
 * settings): lenient blocks on critical only, balanced (the default) on critical and major, strict
 * on minor too, maximalist on every finding with evidence.
 */
export const BLOCKING_SEVERITIES: Record<ReviewStrictness, Finding['severity'][]> = {
  lenient: ['critical'],
  balanced: ['critical', 'major'],
  strict: ['critical', 'major', 'minor'],
  maximalist: ['critical', 'major', 'minor', 'suggestion'],
};

/** A finding blocks by its severity and evidence; only a fix drives a revision (an older stored finding has no kind). */
function blocksBySeverity(finding: Finding, strictness: ReviewStrictness): boolean {
  return BLOCKING_SEVERITIES[strictness].includes(finding.severity) && finding.evidence.trim().length > 0;
}

/** The reviewer prompt's label for the author's Roadmap checks list (roadmap/runPrompt.ts). */
export const CHECKS_SECTION = 'ROADMAP CHECKS THE AUTHOR WROTE';

/** The reviewer prompt's section with the author's screen declarations (prompts.ts). */
export const SCREENS_SECTION = 'AUTHOR SCREEN DECLARATIONS';

/**
 * A finding about the author's checks list or screen declarations (the prompt's section, or the
 * block by its fence name) is a note, never a block: the runtime runs the checks and takes the
 * pictures, the person sees what is missing, and a format problem alone never costs a round
 * (blockRetry.ts). A check can name only a committed criterion, so a lead that proposes criteria
 * cannot write their checks in the round either.
 */
export function isChecksListFinding(finding: Pick<Finding, 'location'>): boolean {
  const location = finding.location.trim().toUpperCase();
  return location.startsWith(CHECKS_SECTION) || location.includes('ORQESTRIA-CHECKS')
    || location.startsWith(SCREENS_SECTION) || location.includes('ORQESTRIA-SCREENS');
}

/** Whether a fix is the default branch's, not this work's (aggregate): the reviewer's word, never about a criterion, never in the repair itself. */
export function onDefaultBranchOnly(finding: Finding, ownsBase = false): boolean {
  return (finding.kind ?? 'fix') === 'fix' && finding.onDefaultBranch === true && !finding.criterion && !ownsBase;
}

/** A review that asks only for the default branch's repairs approves this work (aggregate, the proof of its criteria). */
export function approvesThisWork(review: { verdict: string; findings: Finding[] }, ownsBase = false): boolean {
  if (review.verdict === 'approved') return true;
  if (review.verdict !== 'changes_requested' && review.verdict !== 'rejected') return false;
  const asks = review.findings.filter((f) => f.kind !== 'insight');
  return asks.length > 0 && asks.every((f) => onDefaultBranchOnly(f, ownsBase));
}

export function isSubstantiated(finding: Finding, strictness: ReviewStrictness = 'balanced'): boolean {
  return (finding.kind ?? 'fix') === 'fix' && !finding.outsideChange && !finding.inherited && !finding.note && !finding.ruled && !finding.unverifiedChallenge && !isChecksListFinding(finding) && blocksBySeverity(finding, strictness);
}

/** A decision that blocks: the lead cannot settle it in the work, so the item waits for a choice. */
export function isBlockingDecision(finding: Finding, strictness: ReviewStrictness = 'balanced'): boolean {
  return finding.kind === 'decision' && !finding.note && blocksBySeverity(finding, strictness);
}

/** Smaller findings carried to the next attempt, so they cannot crowd out the blocking ones. */
const MAX_SMALLER_FINDINGS = 20;

/**
 * Word stems of a text: lower case, cut to five characters (inflected languages); words shorter
 * than three letters are left out, numbers are kept, so line 35 and line 120 stay apart.
 */
function stems(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 || /\p{N}/u.test(w)).map((w) => w.slice(0, 5)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * Whether two findings look like the same point: much the same complaint, or the same place with
 * an agreeing complaint or fix. Reviewers reword a repeated point a lot (about a fifth of the
 * words shared, 2026-10-29), so the place and the asked fix carry most of the weight.
 */
export function sameFinding(a: Finding, b: Finding): boolean {
  const place = jaccard(stems(a.location), stems(b.location));
  const said = jaccard(stems(a.evidence), stems(b.evidence));
  const asked = jaccard(stems(a.fix), stems(b.fix));
  return said >= 0.45 || (place >= 0.5 && (said >= 0.2 || asked >= 0.2 || said + asked >= 0.3));
}

/** The question a decision finding asks, as the review_decision block and the decision record word it. */
export function decisionQuestion(f: Finding): string {
  const question = `${f.location ? `${f.location}: ` : ''}${f.evidence}`.trim();
  if (question.length <= 300) return question;
  const cut = question.slice(0, 300);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 200 ? cut.lastIndexOf(' ') : 300).trimEnd()}…`;
}

/** What the aggregation judges the reviews against. */
export interface ReviewScope {
  /** Questions already decided on this work item (reviewDecisions.ts): a decision finding asking one again is a note, not a block. */
  decided?: string[];
  /** Findings the project lead ruled on in this step (leadRulings.ts): reported again, they are notes, not blocks. */
  ruled?: Finding[];
  /** The ids of those questions: a decision finding with a decided id is settled before its wording is compared. */
  decidedIds?: string[];
  /**
   * A revision round: the findings of the previous round. A new fix finding then blocks only on
   * the change under review (`changedFiles`), on an earlier finding, or without a location.
   */
  previous?: Finding[];
  /** The files the revision changed; null when that is not known (everything is in scope), undefined outside a revision. */
  changedFiles?: string[] | null;
  /**
   * Teammates the task description names who hold no seat on this attempt (namedTeammates.ts): a
   * fix finding about their own missing action is nothing the author can do, so it is one decision
   * for the person (seat them, or drop the obligation), not a revision round.
   */
  unseatedTeammates?: string[];
  /** The work is the default branch's own repair (baseCheck.ts): nothing it finds there is excused. */
  ownsBase?: boolean;
}

/** A task_description finding whose subject is an unseated teammate's own action, as a decision. */
function unseatedDecision(finding: Finding, unseated: readonly string[]): Finding {
  if ((finding.kind ?? 'fix') !== 'fix' || finding.requirement !== 'task_description' || !unseated.length) return finding;
  const named = namedTeammates(`${finding.location}\n${finding.evidence}\n${finding.fix}`, unseated.map((name) => ({ id: name, name })));
  return named.length ? { ...finding, kind: 'decision', questionId: `seat-${named[0]!.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` } : finding;
}

/** A question as it is compared: lower case, one space between words. */
const normalizedQuestion = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * How alike the stems of two questions must be for a reworded question to count as the decided
 * one. A different question with the same file prefix and boilerplate ("approve the audit" against
 * "approve the deployment") scores about 0.78 and must still block: a new question is never
 * dropped silently, while a question asked again in nearly the same words is a note.
 */
const SETTLED_SIMILARITY = 0.8;

/** Whether a decision finding asks a question the record says is decided: by its id first, then the same text, or one differing in little more than wording. */
function settled(f: Finding, decided: string[], decidedIds: string[] = []): boolean {
  if (f.questionId && decidedIds.includes(f.questionId)) return true;
  const asked = decisionQuestion(f);
  return decided.some((q) => normalizedQuestion(q) === normalizedQuestion(asked) || jaccard(stems(q), stems(asked)) >= SETTLED_SIMILARITY);
}

/**
 * The destination paths of a unified diff, deduplicated. Git C-quotes control characters and,
 * by default, UTF-8 bytes. An incomplete or unreadable list is unknown, never an empty change:
 * otherwise a revision can silently demote a real blocker in one of the missing files.
 */
export function diffFiles(patch: string): string[] | null {
  if (/^\[diff truncated\]$|^Submodule /m.test(patch)) return null;
  const paths = new Set<string>();
  for (const [header] of patch.matchAll(/^diff .+$/gm)) {
    const match = /^diff --git (?:"(?:[^"\\]|\\.)*"|a\/.+?) ("(?:[^"\\]|\\.)*"|b\/.+)$/.exec(header);
    if (!match) return null;
    let path = match[1]!;
    // An unquoted path can itself contain " b/"; do not guess which separator Git meant.
    if (header.startsWith('diff --git a/') && !path.startsWith('"') && (header.match(/ b\//g)?.length ?? 0) > 1) return null;
    if (path.startsWith('"')) {
      // Decode octal as bytes before UTF-8; decoding each octet as a character corrupts accents.
      const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };
      const bytes: Buffer[] = [];
      let valid = true;
      for (const [part] of path.slice(1, -1).matchAll(/\\(?:[0-7]{3}|.)|[^\\]+/g)) {
        if (!part.startsWith('\\')) bytes.push(Buffer.from(part));
        else if (/^\\[0-3][0-7]{2}$/.test(part)) bytes.push(Buffer.from([parseInt(part.slice(1), 8)]));
        else if (part.length === 2 && escapes[part[1]!] !== undefined) bytes.push(Buffer.from(escapes[part[1]!]!));
        else valid = false;
      }
      if (!valid) return null;
      path = Buffer.concat(bytes).toString('utf8');
    }
    if (!path.startsWith('b/')) return null;
    paths.add(path.slice(2));
  }
  return paths.size || !patch.trim() ? [...paths] : null;
}

/**
 * In a revision round, whether a fix finding is about the change under review: it reports an
 * earlier finding again (`repeats`, or the same point), names no place, or names a changed file
 * (by its path or its name); with the changed files unknown, everything is.
 */
function inScope(f: Finding, scope: ReviewScope): boolean {
  if (f.repeats || scope.previous!.some((p) => sameFinding(p, f)) || f.location.trim() === '') return true;
  if (scope.changedFiles === null || scope.changedFiles === undefined) return true;
  return scope.changedFiles.some((path) => f.location.includes(path) || f.location.includes(path.slice(path.lastIndexOf('/') + 1)));
}

/**
 * Whether a blocking finding's `location` names `changedFile` unambiguously (fail-closed).
 * Strips line/column suffixes (`:42:1`, `#L10-L20`), quotes and leading `./`, `a/` or `b/`.
 * A bare filename without `/` matches only when no other file in `allChangedFiles` shares it.
 */
export function findingNamesChangedFile(location: string, changedFile: string, allChangedFiles: readonly string[]): boolean {
  const cleaned = location
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:\s*-.*)?)$/, '')
    .trim()
    .replace(/^(?:\.\/|[ab]\/)/, '');
  if (!cleaned || !changedFile) return false;
  if (cleaned.includes('/')) {
    return changedFile === cleaned || changedFile.endsWith(`/${cleaned}`);
  }
  const matches = allChangedFiles.filter((file) => file === cleaned || file.endsWith(`/${cleaned}`));
  return matches.length === 1 && matches[0] === changedFile;
}

/**
 * Cleanly approving reviews from the previous round that can be carried forward without an LLM
 * run when a revision only touched files named in the other reviewers' blocking fix findings.
 */
export function eligibleCarryForwardReviews(input: {
  reviewerIds: readonly string[];
  previousReviews: readonly StoredReview[];
  previousArtifactHash: string;
  changedFiles: readonly string[] | null;
  strictness?: ReviewStrictness;
}): Map<string, StoredReview> {
  const { reviewerIds, previousReviews, previousArtifactHash, changedFiles, strictness = 'balanced' } = input;
  const empty = new Map<string, StoredReview>();
  if (reviewerIds.length < 2 || !changedFiles || changedFiles.length === 0) return empty;
  const byReviewer = new Map<string, StoredReview>();
  for (const review of previousReviews) {
    if (review.artifactHash !== previousArtifactHash || review.verdict === 'invalid') continue;
    byReviewer.set(review.reviewerAgentId, review);
  }
  if (reviewerIds.some((id) => !byReviewer.has(id))) return empty;

  const clean = new Map<string, StoredReview>();
  const rerunning: StoredReview[] = [];
  for (const id of reviewerIds) {
    const review = byReviewer.get(id)!;
    const isClean = review.verdict === 'approved'
      && !review.findings.some((f) => isSubstantiated(f, strictness) || isBlockingDecision(f, strictness))
      && !review.requestedSkillIds?.length
      && !review.missingSkills?.length;
    if (isClean) clean.set(id, review);
    else rerunning.push(review);
  }
  if (clean.size === 0 || rerunning.length === 0) return empty;

  const blockingFixes = rerunning.flatMap((r) => r.findings.filter((f) => isSubstantiated(f, strictness) && f.location.trim().length > 0));
  if (blockingFixes.length === 0) return empty;
  const allTargeted = changedFiles.every((file) => blockingFixes.some((f) => findingNamesChangedFile(f.location, file, changedFiles)));
  return allTargeted ? clean : empty;
}

/** A fix of at most this many added and removed lines is read by one reviewer after a check sent approved work back. */
export const SMALL_FIX_LINES = 120;

/**
 * The approvals that stand when a check, not a reviewer, sent work back that every reviewer had approved: all but the
 * one of the reviewer who verified the most criteria, who reads the fix. Empty (everyone reviews) unless the fix is small.
 */
export function approvalsKeptAfterCheck(input: {
  reviewerIds: readonly string[];
  previousReviews: readonly StoredReview[];
  previousArtifactHash: string;
  changes: string;
  strictness?: ReviewStrictness;
}): Map<string, StoredReview> {
  const { reviewerIds, previousReviews, previousArtifactHash, changes, strictness = 'balanced' } = input;
  const lines = changes.split('\n').filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---) /.test(line)).length;
  if (reviewerIds.length < 2 || lines === 0 || lines > SMALL_FIX_LINES) return new Map();
  const reviews = reviewerIds.map((id) => previousReviews.find((r) => r.reviewerAgentId === id && r.artifactHash === previousArtifactHash));
  const approved = reviews.filter((r): r is StoredReview => r?.verdict === 'approved' && !r.missingSkills?.length
    && !r.findings.some((f) => isSubstantiated(f, strictness) || isBlockingDecision(f, strictness)));
  if (approved.length !== reviewerIds.length) return new Map();
  const reads = approved.reduce((most, r) => ((r.verified?.length ?? 0) > (most.verified?.length ?? 0) ? r : most));
  return new Map(approved.filter((r) => r !== reads).map((r) => [r.reviewerAgentId, r]));
}

export interface ReviewOutcome {
  blocking: boolean;
  reasons: string[];
  /** Findings the next attempt must address. */
  findings: Finding[];
  /**
   * Every finding that is neither blocking (`findings`, `decisions`) nor an insight: minor,
   * suggestion, without evidence, or a decision already decided. The next attempt gets them too:
   * dropped, they came back a round later as major findings.
   */
  smaller: Finding[];
  /** Blocking decisions: they end the revision loop and wait for a choice (review_decision). */
  decisions: Finding[];
  /** What the plan did not consider: never blocking, passed on to the hub as proposals. */
  insights: Finding[];
  /** Fixes the default branch has too: never blocking this work, they go to the default branch's repair task. */
  inherited: Finding[];
  /** Distinct providers that produced a valid review. */
  independentProviders: number;
}

/** `nameOf` names a reviewer in the reasons, which a person reads on a blocked card. */
export function aggregate(reviews: StoredReview[], required: number, nameOf: (agentId: string) => string = (id) => id, strictness: ReviewStrictness = 'balanced', scope: ReviewScope = {}): ReviewOutcome {
  const reasons: string[] = [];
  const findings: Finding[] = [];
  const smaller: Finding[] = [];
  const decisions: Finding[] = [];
  const insights: Finding[] = [];
  const inherited: Finding[] = [];
  const decided = scope.decided ?? [];
  if (reviews.length < required) reasons.push(`only ${reviews.length} of ${required} reviews were submitted`);
  for (const review of reviews) {
    if (review.verdict === 'invalid') {
      reasons.push(`review by ${nameOf(review.reviewerAgentId)} was not valid JSON in the required format`);
      continue;
    }
    // In a revision round a new fix finding outside the change under review is a note, never a block.
    const unseated = review.findings.map((f) => unseatedDecision(f, scope.unseatedTeammates ?? []))
      .map((f) => { const ruling = scope.ruled?.find((r) => sameFinding(r, f)); return ruling?.ruled ? { ...f, ruled: ruling.ruled, ...(ruling.reason ? { reason: ruling.reason } : {}) } : f; });
    // A fix the default branch has too, about no criterion of this work, is not this work's: the default branch's repair takes it.
    const scoped = (scope.previous
      ? unseated.map((f) => ((f.kind ?? 'fix') === 'fix' && !inScope(f, scope) ? { ...f, outsideChange: true as const } : f))
      : unseated).map((f) => (onDefaultBranchOnly(f, scope.ownsBase) ? { ...f, inherited: true as const } : f));
    const own = scoped.filter((f) => !f.inherited);
    inherited.push(...scoped.filter((f) => f.inherited));
    const substantiated = scoped.filter((f) => isSubstantiated(f, strictness));
    const deciding = scoped.filter((f) => isBlockingDecision(f, strictness) && !settled(f, decided, scope.decidedIds ?? []));
    if (deciding.length) reasons.push(`${deciding.length} decision(s) the lead cannot make, from ${nameOf(review.reviewerAgentId)}`);
    decisions.push(...deciding);
    insights.push(...scoped.filter((f) => f.kind === 'insight'));
    if (review.verdict === 'rejected' && !(own.length === 0 && scoped.length > 0)) reasons.push(`rejected by ${nameOf(review.reviewerAgentId)}: ${review.summary || 'no summary'}`);
    // A maximalist reviewer's "changes requested" blocks even without a finding that would.
    else if (strictness === 'maximalist' && review.verdict === 'changes_requested' && !substantiated.length && !deciding.length) reasons.push(`changes requested by ${nameOf(review.reviewerAgentId)}: ${review.summary || 'no summary'}`);
    if (substantiated.length) {
      reasons.push(`${substantiated.length} substantiated ${strictness === 'balanced' ? 'critical/major' : BLOCKING_SEVERITIES[strictness].join('/')} finding(s) from ${nameOf(review.reviewerAgentId)}`);
    }
    findings.push(...(review.verdict === 'rejected' && own.length && !substantiated.length && !deciding.length ? [{ severity: 'major' as const, location: '', evidence: review.summary, fix: '' }] : substantiated));
    smaller.push(...own.filter((f) => !substantiated.includes(f) && !deciding.includes(f) && f.kind !== 'insight'));
  }
  const valid = reviews.filter((r) => r.verdict !== 'invalid');
  return {
    blocking: reasons.length > 0,
    reasons,
    findings,
    smaller: smaller.slice(0, MAX_SMALLER_FINDINGS),
    decisions,
    insights,
    inherited,
    independentProviders: new Set(valid.map((r) => r.provider)).size,
  };
}

/**
 * The blocking findings a revision's reviewers report again: those naming a blocking finding of the
 * previous round (F1, F2, … in the order the reviewer prompt numbers them). The lead had its
 * revision for it, so another round would only spend the run budget: a person decides.
 */
export function repeatedFindings(previous: Finding[], current: Finding[], strictness: ReviewStrictness = 'balanced'): Finding[] {
  const count = previous.filter((f) => isSubstantiated(f, strictness)).length;
  return current.filter((f) => {
    const number = Number(/^F(\d+)$/i.exec(f.repeats ?? '')?.[1] ?? 0);
    return number >= 1 && number <= count && isSubstantiated(f, strictness);
  });
}

/** Compare actual reviewed content and evidenced blockers, independent of wording of the proposed fix. */
export function reviewRevisionFingerprint(content: string, reviews: StoredReview[], required: number, strictness: ReviewStrictness = 'balanced', scope: ReviewScope = {}): string | null {
  if (reviews.length < required || reviews.some(review => review.verdict === 'invalid')) return null;
  const outcome = aggregate(reviews, required, undefined, strictness, scope);
  if (!outcome.blocking || !outcome.findings.length || outcome.findings.some(finding => !finding.evidence.trim())) return null;
  const normalize = (value: string) => value.trim().replace(/\s+/g, ' ');
  const findings = [...new Set(outcome.findings.map(finding => JSON.stringify([
    finding.severity, normalize(finding.location), normalize(finding.evidence),
  ])))].sort();
  // Artifact.contentHash also includes the checkpoint SHA; metadata changes alone are not progress.
  return createHash('sha256').update(JSON.stringify([content, findings])).digest('hex');
}
