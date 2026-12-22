/**
 * What proves a work item's acceptance criteria (docs/superpowers/specs/2026-10-30-conversation-and-task-spine-design.md, Part E).
 * The test step, the preview step and a phase approval write entries with the run's id; the
 * person's own check has none and holds for every run. A work item is done only when every
 * criterion has an entry: the orchestrator's gate and the manual move to done both read `evidenceGaps`.
 */
import { z } from 'zod';
import type { WorkItem } from '../workItems.ts';

export const EVIDENCE_KINDS = ['test', 'preview', 'review', 'person', 'audit'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Independent verification requirements, separate from the observable acceptance text. */
export interface AcceptanceCheck {
  kind: EvidenceKind;
  role?: string;
  confirm?: string;
}
export type AcceptanceChecks = Array<AcceptanceCheck[] | null>;
export const acceptanceChecksSchema = z.array(z.array(z.object({
  kind: z.enum(EVIDENCE_KINDS), role: z.string().trim().min(1).max(200).optional(),
  confirm: z.string().trim().min(1).max(2000).optional(),
}).strict()).min(1).max(4).nullable()).max(30);

export interface Evidence {
  kind: EvidenceKind;
  /** 0-based index into the item's acceptance; null proves every criterion (a test run, a preview, a review that named none). */
  criterion: number | null;
  /** What proves it: the artifact id of the test report or preview, the review's id, or the person's reason. */
  ref: string;
  /** The run it came from; null for the person's own check, which holds for every run. */
  runId: string | null;
  by: string;
  at: string;
  /** Retained audit proof superseded by a new Dynamic writing attempt. */
  invalidatedByAttempt?: string;
  /** A review of one criterion that stands in for the kinds its run could not produce: no preview step, no test suite. */
  standsInFor?: EvidenceKind[];
  /** The expert checks this review carried out, where its criterion asks for several (seatReviewRoles). */
  roles?: string[];
}

/** One role, however it is spaced or cased. */
export const roleKey = (role: string) => role.trim().replace(/\s+/g, ' ').toLowerCase();

/** The different roles a criterion's review checks name, each once. */
export function reviewRoles(checks: readonly AcceptanceCheck[] | null | undefined): string[] {
  const roles = new Map<string, string>();
  for (const check of checks ?? []) if (check.kind === 'review' && check.role && !roles.has(roleKey(check.role))) roles.set(roleKey(check.role), check.role);
  return [...roles.values()];
}

/** The reviewers a task needs so that every role a criterion names can be another teammate. */
export function rolesPerCriterion(checks: AcceptanceChecks | null | undefined): number {
  return Math.max(0, ...(checks ?? []).map((list) => reviewRoles(list).length));
}

/**
 * Which of a criterion's expert checks one reviewer does, when they name different roles; undefined when they do not.
 * A role goes to the reviewer whose name or role it is, the rest in seat order. With fewer reviewers than roles one
 * does several, and is told so. The reviewer's prompt and the stored evidence both read this.
 */
export function seatReviewRoles(checks: readonly AcceptanceCheck[] | null | undefined, seats: ReadonlyArray<{ id: string; name: string; role: string }>, seatId: string): string[] | undefined {
  const roles = reviewRoles(checks);
  if (roles.length < 2) return undefined;
  const index = seats.findIndex((seat) => seat.id === seatId);
  if (index < 0) return roles;
  const mine = new Map<string, string[]>(seats.map((seat) => [seat.id, []]));
  const open = roles.filter((role) => {
    const fit = seats.find((seat) => !mine.get(seat.id)!.length && [seat.name, seat.role].some((name) => roleKey(name) === roleKey(role)));
    if (fit) mine.get(fit.id)!.push(role);
    return !fit;
  });
  const free = seats.filter((seat) => !mine.get(seat.id)!.length);
  open.forEach((role, i) => mine.get((free[i] ?? seats[i % seats.length]!).id)!.push(role));
  return mine.get(seatId)!.length ? mine.get(seatId)! : [roles[index % roles.length]!];
}

/** One review proves one expert's check: where a criterion names several roles, the review must be the one that did this role's. */
function reviewProves(entry: Evidence, check: AcceptanceCheck, checks: readonly AcceptanceCheck[]): boolean {
  const role = check.role;
  return !role || reviewRoles(checks).length < 2 || [entry.by, ...(entry.roles ?? [])].some((name) => roleKey(name) === roleKey(role));
}

type EvidenceItem = Pick<WorkItem, 'acceptance' | 'evidence'> & { acceptanceChecks?: AcceptanceChecks | null };

export interface EvidenceGap {
  /** 0-based index into the item's acceptance criteria. */
  criterion: number;
  /** The declared checks still unproven; null means no check kinds were declared. */
  missing: AcceptanceCheck[] | null;
}

/** The exact unmet obligations, retaining each declared check's role and confirmation. */
export function evidenceGapDetails(item: EvidenceItem, runId: string | null): EvidenceGap[] {
  const gaps: EvidenceGap[] = [];
  for (let index = 0; index < item.acceptance.length; index++) {
    const applicable = item.evidence.filter((entry) => !entry.invalidatedByAttempt && (entry.runId === runId || (entry.runId === null && entry.kind === 'person'))
      && (entry.criterion === null || entry.criterion === index));
    const checks = item.acceptanceChecks?.[index];
    const missing = checks?.length
      ? checks.filter((check) => !applicable.some((entry) => (entry.kind === check.kind && (check.kind !== 'review' || (entry.criterion === index && reviewProves(entry, check, checks))))
        || (entry.criterion === index && entry.standsInFor?.includes(check.kind))))
      : null;
    if (missing ? missing.length > 0 : applicable.length === 0) gaps.push({ criterion: index, missing });
  }
  return gaps;
}

/**
 * An epic's criterion that names several experts is proven by the experts who reviewed the same criterion in its
 * parts (the plan copies each top-level criterion into a part unchanged): their valid reviews, carried up once.
 */
export function childRoleReviews(root: EvidenceItem, children: ReadonlyArray<Pick<WorkItem, 'id' | 'acceptance' | 'evidence'>>): Array<Omit<Evidence, 'at'>> {
  const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
  const carried: Array<Omit<Evidence, 'at'>> = [];
  root.acceptance.forEach((text, criterion) => {
    if (reviewRoles(root.acceptanceChecks?.[criterion]).length < 2) return;
    for (const child of children) {
      const index = child.acceptance.findIndex((own) => same(own, text));
      if (index < 0) continue;
      for (const entry of child.evidence) {
        if (entry.kind !== 'review' || entry.criterion !== index || entry.invalidatedByAttempt) continue;
        const ref = `${child.id}: ${entry.ref}`;
        if (root.evidence.some((have) => have.criterion === criterion && have.ref === ref && have.by === entry.by)) continue;
        carried.push({ kind: 'review', criterion, ref, runId: null, by: entry.by, ...(entry.roles ? { roles: entry.roles } : {}) });
      }
    }
  });
  return carried;
}

/** The completion gates use the same proof predicate as the detailed recovery diagnostic. */
export function evidenceGaps(item: EvidenceItem, runId: string | null): number[] {
  return evidenceGapDetails(item, runId).map(gap => gap.criterion);
}

/** Host-normalized evidence of one preview attempt, shared by its producer and task completion. */
export interface PreviewCompletionEvidence {
  screensRequired: boolean;
  runId: string;
  artifactId: string;
  attachments: number;
  summary: { skipped: boolean; shots: number; failed: number; error?: unknown };
  verdict?: string;
  inFlight?: readonly unknown[];
  recoveryRequired?: boolean;
  expectedCheckIds: readonly string[];
  checks: ReadonlyArray<{
    checkId: string; kind: string; sourceRunId: string | null; artifactId: string; result: string;
    execution?: { state: string; timedOut?: boolean; cancelled?: boolean; exitCode?: number | null };
  }>;
}

/** A checks-only step proves its own complete batch, not a screen or another run's success. */
export function previewCompletionSatisfied(proof: PreviewCompletionEvidence): boolean {
  if (proof.inFlight?.length || proof.recoveryRequired) return false;
  if (proof.summary.skipped) return true; // Preserve the explicit no-preview decision.
  if (proof.summary.error || proof.summary.failed !== 0 || proof.verdict && proof.verdict !== 'shown') return false;
  if (proof.screensRequired) return proof.summary.shots >= 1 && proof.attachments >= 1;
  const expected = new Set(proof.expectedCheckIds);
  if (!expected.size || expected.size !== proof.expectedCheckIds.length || proof.checks.length !== expected.size) return false;
  return proof.checks.every(check => {
    if (!expected.delete(check.checkId) || !['command', 'test', 'api', 'browser'].includes(check.kind)
      || check.sourceRunId !== proof.runId || check.artifactId !== proof.artifactId || check.result !== 'passed') return false;
    // Legacy receipts predate process metadata. When present, uncertainty is never a pass.
    return !check.execution || check.execution.state === 'completed' && !check.execution.timedOut && !check.execution.cancelled;
  });
}
