/**
 * The look before the reviews: the change is started and photographed on the screens its lead named, and held against
 * the design, before any reviewer reads it. What is visibly wrong goes straight back to the lead, so reviewers do not
 * approve work that the Preview at the end would send back and then read it all again. The Preview phase stays the
 * proof: it takes these pictures over when the reviewed change is the very same commit, and looks again otherwise.
 * This look only spares rounds, so it never blocks a run.
 */
import { transaction } from '../db.ts';
import { AbortedError, ACTOR, type Artifact, type Attempt, type Orchestrator, type Run } from '../orchestrator.ts';
import type { Project } from '../projects.ts';
import { latestCodeStep, type ResolvedStep } from '../workflow/steps.ts';
import type { WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';
import { backToCode, capturePreview, leadScreens, recordPreview, sentBackScreens, triesOut, tryoutFinding } from './checks.ts';
import { checkDesignFidelity, deviationFinding, type FidelityResult } from './designFidelity.ts';

/** After this many send-backs in a run the reviewers judge the work whatever the look finds. */
const MAX_SEND_BACKS = 2;

type Look = Awaited<ReturnType<typeof capturePreview>>;
/** The pictures of the last look of each run, for its next step; a restart forgets them and they are taken again. */
const looks = new WeakMap<Orchestrator, Map<string, Look & { commit: string; at: number }>>();
/** Well inside the day an upload no report shows is kept (attachments.ts). */
const LOOK_TTL_MS = 12 * 3_600_000;

/** The pictures the look took of this very commit, given once: a picture belongs to one report. */
export function takeLook(o: Orchestrator, runId: string, commit: string | null): Look | null {
  const look = looks.get(o)?.get(runId);
  looks.get(o)?.delete(runId);
  return look && look.commit === commit && Date.now() - look.at < LOOK_TTL_MS ? look : null;
}

/** What the look found, kept with the attempt; `commit` is the change it saw, `unseen` a look that could not judge the screens. */
interface EarlyLook { commit: string; sentBack: boolean; unseen: boolean; fidelity: string | null }

/** True when the look sent the change back to its lead. */
export async function lookBeforeReview(o: Orchestrator, s: {
  run: Run; attempt: Attempt; phase: ResolvedStep; project: Project; item: WorkItem; worktree: Worktree; signal: AbortSignal; artifact: Artifact | null; reviewers: readonly unknown[];
}): Promise<boolean> {
  const { run, attempt, item, artifact } = s;
  if (!s.reviewers.length || artifact?.kind !== 'change' || !artifact.commitSha || artifact.content.includes('NO_CHANGES:')) return false;
  if (!triesOut(o, run) || latestCodeStep(run.phases, run.phases.indexOf('preview')) !== run.currentPhaseIndex) return false;
  if (o.getAttempt(attempt.id).selection.earlyLook || o.reviews(attempt.id).length) return false;
  const earlier = o.attempts(run.id).flatMap((a) => (a.selection.earlyLook as EarlyLook | undefined) ?? []);
  // Where the app could not be seen once, trying it twice a round only costs time: the Preview deals with that.
  if (earlier.some((look) => look.unseen) || earlier.filter((look) => look.sentBack).length >= MAX_SEND_BACKS) return false;
  const screens = leadScreens(o, run.id);
  if (!screens?.length) return false;
  const { taken, verdict } = await capturePreview(o, s.project, s.worktree, item, screens, s.signal, sentBackScreens(o, run.id));
  const fidelity: FidelityResult | null = verdict?.kind === 'shown'
    ? await checkDesignFidelity(o, run, attempt, o.stepFor(run, 'preview'), item, s.worktree, taken.stored, s.signal) : null;
  if (s.signal.aborted || o.getRun(run.id).state !== 'active') throw new AbortedError();
  const finding = verdict?.kind === 'sent_back' ? tryoutFinding(verdict) : fidelity?.deviations.length ? deviationFinding(fidelity.deviations) : null;
  const look: EarlyLook = { commit: artifact.commitSha, sentBack: finding !== null, unseen: verdict?.kind !== 'shown' && verdict?.kind !== 'sent_back', fidelity: fidelity?.made ? fidelity.report : null };
  transaction(o.d.db, () => {
    o.mergeSelection(attempt.id, (selection) => ({ ...selection, earlyLook: look, ...(verdict?.kind === 'sent_back' ? { sentBackScreens: verdict.screens } : {}) }));
    if (!finding) return;
    if (fidelity) taken.report += `\n\n${fidelity.report}`;
    recordPreview(o, run, attempt.id, item, taken, 'early', verdict);
    // The outcome of every attempt a check sent back before its reviews: the findings it carried and the reviewers' baseline depend on it.
    o.setAttempt(attempt.id, { state: 'complete', outcome: 'fast gate deferred to testing' });
    backToCode(o, run, run.currentPhaseIndex, { finding, reason: finding.location === 'preview' ? 'try-out failed' : 'design deviation',
      exhausted: (rounds) => ({ code: 'tryout_rounds', rounds }), selection: { reopenedByTryout: true }, free: true });
  });
  if (!finding && verdict?.kind === 'shown') looks.set(o, (looks.get(o) ?? new Map()).set(run.id, { taken, verdict, commit: artifact.commitSha, at: Date.now() }));
  return finding !== null;
}

/** The design comparison made before the reviews, when the Preview shows the very same change; null: compare now. */
export function comparedBeforeReview(o: Orchestrator, runId: string, commit: string): FidelityResult | null {
  const look = o.attempts(runId).findLast((a) => a.selection.earlyLook)?.selection.earlyLook as EarlyLook | undefined;
  return look && !look.sentBack && look.fidelity && look.commit === commit ? { report: look.fidelity, deviations: [], made: true } : null;
}
