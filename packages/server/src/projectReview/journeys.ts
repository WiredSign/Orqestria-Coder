/**
 * The product's main paths, walked on the merged app with the Roadmap's check runner. A journey that fails is looked at
 * again by its author (the mistake may be the check's) and walked a second time; only one that fails twice is a finding.
 */
import { m } from '@orqestria/i18n';
import type { Project } from '../projects.ts';
import { CHECKS_FENCE, parseChecks, repeatableCheck } from '../roadmap/checks.ts';
import type { CheckDef } from '../roadmap/types.ts';
import type { RoadmapVerifier } from '../roadmap/verifier.ts';
import { data } from '../workflow/prompts.ts';
import type { ReviewAnswer } from './prompt.ts';
import type { JourneyResult, NewFinding } from './types.ts';

interface JourneyDeps { verifier: Pick<RoadmapVerifier, 'runChecks'>; turn: (prompt: string) => Promise<string>; runs: Set<AbortController> }

/** The journey's own check, as the Roadmap's validator takes it; null when it is none, or may act outside the try-out app. */
function checkOf(raw: Record<string, unknown>, id: string): CheckDef | null {
  const [check] = parseChecks(`\`\`\`${CHECKS_FENCE}\n${JSON.stringify([{ ...raw, criterionId: id }])}\n\`\`\``, new Set([id])).checks;
  return check && (check.kind === 'command' || repeatableCheck(check)) ? check : null;
}

export async function runJourneys(d: JourneyDeps, project: Project, commit: string, journeys: ReviewAnswer['journeys']): Promise<{ results: JourneyResult[]; stopped: boolean }> {
  const walks = journeys.map((journey, i) => ({ id: `journey-${i + 1}`, title: journey.title, check: checkOf(journey.check, `journey-${i + 1}`), result: { title: journey.title, result: 'not_run', reason: m.srv_project_review_journey_unusable(), pictures: [] } as JourneyResult }));
  const controller = new AbortController();
  d.runs.add(controller);
  const walk = async (list: typeof walks) => {
    if (!list.length || controller.signal.aborted) return [];
    const ran = await d.verifier.runChecks(project, list.map((w) => w.check!), commit, controller.signal);
    for (const [i, w] of list.entries()) {
      const one = ran[i];
      if (one) w.result = { title: w.title, result: one.outcome.result, reason: one.outcome.reason, pictures: one.pictures };
    }
    return ran;
  };
  try {
    const runnable = walks.filter((w) => w.check);
    const ran = await walk(runnable);
    const failed = runnable.flatMap((w, i) => (ran[i]?.outcome.result === 'failed' ? [{ w, log: ran[i].outcome.log }] : []));
    if (failed.length && !controller.signal.aborted) {
      // Without the second look a failure may be the journey's own mistake: it then proves nothing.
      const answer = await d.turn([
        'You wrote these journeys through the product in the current folder (read-only: change nothing). They failed on the running app. Decide for each from the repository whether the journey itself is wrong (a label, a route, a command that does not match the product) or the product does not do it. When the journey is wrong, answer it corrected, of the same kind and with the same "criterionId"; never make it weaker so that it passes. When the product is wrong, leave it out.', // i18n-ignore: model input
        data('FAILED JOURNEYS', failed.map(({ w, log }) => `- ${w.title}: ${JSON.stringify(w.check)}\n  ${w.result.reason ?? ''}\n  ${log.join('\n  ')}`).join('\n')),
        `End with the block: \`\`\`${CHECKS_FENCE} and a JSON array of the corrected ones, or [].`, // i18n-ignore: model input
      ].join('\n\n')).catch(() => null);
      if (answer === null) {
        for (const { w } of failed) w.result = { ...w.result, result: 'not_run' };
        return { results: walks.map((w) => w.result), stopped: controller.signal.aborted };
      }
      const { checks } = parseChecks(answer, new Set(failed.map(({ w }) => w.id)));
      for (const { w } of failed) {
        const fixed = checks.find((check) => check.criterionId === w.id && check.kind === w.check!.kind);
        if (fixed && (fixed.kind === 'command' || repeatableCheck(fixed))) w.check = fixed;
      }
      await walk(failed.map(({ w }) => w));
    }
    return { results: walks.map((w) => w.result), stopped: controller.signal.aborted };
  } finally {
    d.runs.delete(controller);
  }
}

export function journeyFindings(journeys: JourneyResult[]): Array<Omit<NewFinding, 'evidenceHash'>> {
  return journeys.filter((journey) => journey.result === 'failed').map((journey) => ({
    kind: 'unusable', impact: 'blocks_goal', certainty: 'certain', next: 'fix', ownerField: 'none',
    title: journey.title.slice(0, 120), what: m.srv_project_review_journey_failed({ reason: journey.reason ?? '' }), consequence: m.srv_project_review_journey_consequence(),
    evidence: [], roadmapItemId: null, question: null, options: [], asIs: null, journey: journey.title, proven: true,
  }));
}
