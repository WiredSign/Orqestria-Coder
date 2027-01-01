/**
 * The finished screens held against the accepted design (the fidelity ledger): after the try-out
 * photographed the change, an independent teammate (never the developer who built it) sets the
 * screenshots beside the design.md and the sample screens the developer worked from, and says for
 * each explicit decision of that design whether the screens keep it. Only a clear deviation from an
 * explicit decision goes back to the developer; taste, pixel-level guesses and what the screens do
 * not show stay in the report. Without an accepted design pinned to the code step, the working design the
 * team chose and the developer was given is held instead; with neither, nothing is judged.
 */
import type { Attachment } from '../attachments.ts';
import type { ContextRef } from '../knowledge.ts';
import { acceptedDesignContext } from '../moodboard/context.ts';
import { DESIGN_KEY } from '../moodboard/types.ts';
import { AbortedError, type Attempt, type Orchestrator, type Run } from '../orchestrator.ts';
import { isAbort, type Shot } from '../preview.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import { data } from '../workflow/prompts.ts';
import type { Finding } from '../workflow/reviews.ts';
import { latestCodeStep, type ResolvedStep } from '../workflow/steps.ts';
import type { WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';
import { workingDesign } from './directionRound.ts';
import { executeAgent } from './execution.ts';

export const FIDELITY_FENCE = 'orqestria-design-fidelity';
/** Enough pictures to judge a change by; more ran a visual reviewer out of room (reviewSheets.ts). */
const MAX_PICTURES = 8;

export interface FidelityEntry { decision: string; status: 'matches' | 'deviates' | 'not_shown'; evidence: string }
/** `made` false: nobody could compare, and the report says why. */
export interface FidelityResult { report: string; deviations: FidelityEntry[]; made: boolean }

/** The last ledger block of an answer; null when there is none or it is not a list of entries. */
export function parseFidelity(answer: string): FidelityEntry[] | null {
  const blocks = [...answer.matchAll(new RegExp('```' + FIDELITY_FENCE + '\\s*\\n([\\s\\S]*?)```', 'g'))];
  const last = blocks.at(-1)?.[1];
  if (last === undefined) return null;
  let value: unknown;
  try { value = JSON.parse(last); } catch { return null; }
  if (!Array.isArray(value)) return null;
  const entries = value.filter((entry): entry is FidelityEntry => typeof entry === 'object' && entry !== null
    && typeof entry.decision === 'string' && entry.decision.trim() !== '' && typeof entry.evidence === 'string'
    && ['matches', 'deviates', 'not_shown'].includes(entry.status));
  return entries.length === value.length ? entries : null;
}

function fidelityPrompt(design: string, item: WorkItem, shots: Array<{ shot: Shot; attachment: Attachment }>): string {
  const screens = shots.map(({ shot, attachment }) => `- ${attachment.name}: "${shot.screen.title}" at ${shot.url} (${shot.viewport})`).join('\n');
  return [
    'DESIGN FIDELITY CHECK. You are an independent teammate holding the finished screens against the project design the developer worked from. You change no file.',
    design,
    data('WORK ITEM', [item.title, item.description, ...item.acceptance.map((line) => `- ${line}`)].filter(Boolean).join('\n')),
    data('SCREENSHOTS OF THE RUNNING CHANGE (attached)', screens),
    'The design\'s own pictures are attached too, and its design.md when it has one. For each explicit decision of that design that these screens could show (colour, type, spacing, layout, components, imagery, tone of the copy, whatever the design fixes), say whether the screenshots keep it. "deviates" only for a clear, visible contradiction of an explicit decision; never for taste, a guess about exact pixels or colours you cannot tell apart, or something the design leaves open. "not_shown" when these screens do not show the decision. One line of concrete evidence each: what the screenshot shows.',
    `End your answer with a fenced block tagged ${FIDELITY_FENCE}: a JSON array of {"decision": string, "status": "matches" | "deviates" | "not_shown", "evidence": string}, one entry per decision.`,
  ].join('\n\n');
}

/**
 * Judges the stored screenshots of a try-out against the accepted design version the code step
 * worked from. Null when there is nothing to judge; a judgement that could not be made is said in
 * the report and sends nothing back.
 */
export async function checkDesignFidelity(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, item: WorkItem,
  worktree: Worktree, stored: Array<{ shot: Shot; attachment: Attachment }>, signal: AbortSignal): Promise<FidelityResult | null> {
  if (!stored.length || !o.d.attachments || !o.d.knowledge) return null;
  const codeIndex = latestCodeStep(run.phases, run.phases.indexOf(phase.id));
  const code = codeIndex === undefined ? undefined : o.attempts(run.id).findLast((a) => a.phase === run.phases[codeIndex] && a.leadAgentId);
  const pinned = (code?.contextRefs as ContextRef[] | undefined)?.find((ref) => ref.canonicalKey === DESIGN_KEY);
  // Without an accepted design, the working design the developer was given (directionRound.ts).
  const working = !pinned && code?.selection.workingDesign ? await workingDesign(o.d, run.projectId) : null;
  if (!code?.leadAgentId || !(pinned || (working && working.id === code.selection.workingDesign))) return null;
  const notCompared = (reason: string): FidelityResult => ({ report: `Design comparison not made: ${reason}.`, deviations: [], made: false });
  const developer = o.agentById(code.leadAgentId);
  const judge = developer ? o.selectReviewers(phase, developer, item, { count: 1, fill: false, modes: ['verify'], skipSilent: false }).agents[0] : undefined;
  if (!judge) return notCompared('no teammate other than the developer is available to judge');
  if (pinned && o.d.knowledge.design(run.projectId)?.version !== pinned.version) return notCompared(`the accepted design changed after the developer read version ${pinned.version}`);
  try {
    const design = working ?? await acceptedDesignContext(run.projectId, o.d.knowledge, o.d.moodboard);
    const pictures = stored.slice(0, MAX_PICTURES);
    // The judge reads these with the prompt, the way a reviewer reads a change's sheets (execution.ts).
    const files = [...design.files.filter((file) => file.kind === 'text'), ...design.files.filter((file) => file.kind === 'image').slice(0, MAX_PICTURES),
      ...o.d.attachments.files(pictures.map((p) => p.attachment))];
    o.mergeSelection(attempt.id, (selection) => ({ ...selection, reviewSheets: { key: 'design-fidelity', images: files.length, files } }));
    const outcome = await executeAgent(o, run, attempt, { ...phase, mode: 'read_only' }, judge, 'reviewer',
      async () => fidelityPrompt(design.prompt, item, pictures), worktree.path, signal, roadmapTaskFingerprint(item), 'design_fidelity');
    if (!outcome.ok || !outcome.result?.answer) return notCompared(`${judge.name} could not answer (${outcome.errorClass ?? 'no answer'})`);
    const entries = parseFidelity(outcome.result.answer);
    if (!entries) return notCompared(`${judge.name} gave no valid ${FIDELITY_FENCE} block`);
    const lines = entries.map((e) => `- ${e.status}: ${e.decision}. ${e.evidence}`);
    return { report: [`Design comparison by ${judge.name} against ${pinned ? `design.md version ${pinned.version}` : 'the working design the team chose'}:`, ...lines].join('\n'), deviations: entries.filter((e) => e.status === 'deviates'), made: true };
  } catch (error) {
    if (signal.aborted || isAbort(error) || error instanceof AbortedError) throw new AbortedError();
    return notCompared(error instanceof Error ? error.message : String(error));
  }
}

/** The finding a deviation sends back to the code step. */
export function deviationFinding(deviations: readonly FidelityEntry[]): Finding {
  return { severity: 'major', location: 'accepted design', evidence: deviations.map((e) => `- ${e.decision}: ${e.evidence}`).join('\n').slice(-3000), fix: 'Make these screens keep the accepted design\'s decisions; if a decision cannot hold for this change, say why in your summary instead of drifting from it' };
}
