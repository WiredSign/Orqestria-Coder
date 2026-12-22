/**
 * Level 2 of the recovery autonomy design (§4): a way forward that changes how the work is done,
 * not what done means. The project lead applies it by itself in Autonomous mode, with a checkpoint
 * the person can undo from the hub note (chat.ts). What the host checks before that: the acceptance
 * criteria are untouched and every one stays covered, the text carries no risky or owner-reserved
 * instruction (less what the owner's allowances clear, allowances.ts), and a dropped obligation is a
 * sentence of the description that names a teammate. A revised criterion keeps the business result it
 * serves (the speaker's keepsOutcome); one that changes it is the person's.
 */
import type { RecoveryStrategy } from '../runRecovery.ts';
import { allowedRisk, ownerReserved, type AllowanceId } from './allowances.ts';
import { commandKinds, type RiskKind } from '../chatTasks.ts';
import { namedTeammates, type NamedAgent } from './namedTeammates.ts';

export type Level2Kind = 'change_method' | 'decompose_within_scope' | 'drop_obligation' | 'revise_criterion';

export function isLevel2(kind: string | undefined): kind is Level2Kind {
  return kind === 'change_method' || kind === 'decompose_within_scope' || kind === 'drop_obligation' || kind === 'revise_criterion';
}

export type Level2Refusal = 'risky' | 'owner' | 'criteria' | 'obligation' | 'outcome';

/** The words of a level-2 way forward the host checks: its label, its instruction and the sentence it drops. */
export function level2Text(choice: RecoveryStrategy): string {
  return `${choice.label}. ${choice.instruction} ${choice.obligation ?? ''} ${choice.revisedCriterion ?? ''}`;
}

export function level2Gate(
  item: { description: string; acceptance: readonly string[]; manualReviewerIds: readonly string[] },
  choice: RecoveryStrategy,
  agents: ReadonlyArray<NamedAgent>,
  allowances: ReadonlyArray<AllowanceId> = [],
): { ok: true } | { ok: false; reason: Level2Refusal; risk?: RiskKind } {
  const text = level2Text(choice);
  // The step's declared effect (levels.ts ownerReason): a named owner field is the owner's; "none" leaves prose patterns
  // alone (the host already had the speaker confirm a contradiction) and keeps only a literal destructive command.
  if (choice.ownerEffect && choice.ownerEffect !== 'none') return { ok: false, reason: 'owner' };
  const none = choice.ownerEffect === 'none';
  const risk = !none || commandKinds(text).length > 0 ? allowedRisk(text, allowances, choice.environment) : null;
  if (risk) return { ok: false, reason: 'risky', risk };
  if (!none && ownerReserved(text, allowances, choice.environment)) return { ok: false, reason: 'owner' };
  if (choice.kind === 'revise_criterion') {
    // A new wording of one existing criterion; whether the business result stays is the speaker's structured call.
    const index = choice.criterion, text = choice.revisedCriterion?.trim();
    if (index === undefined || index >= item.acceptance.length || !text || text === item.acceptance[index]?.trim()) return { ok: false, reason: 'criteria' };
    return choice.keepsOutcome === true ? { ok: true } : { ok: false, reason: 'outcome' };
  }
  if (choice.kind === 'drop_obligation') {
    // One sentence of the description, as sentenceNaming splits it: a span of two could take a requirement with it.
    const sentence = choice.obligation?.trim();
    const sentences = item.description.split(/(?<=[.!?])\s+/).map((part) => part.trim());
    if (!sentence || !sentences.includes(sentence) || !namedTeammates(sentence, agents).length) return { ok: false, reason: 'obligation' };
    return { ok: true };
  }
  // A method change or a decomposition keeps every criterion, and says where its basis is and how it is checked.
  const criteria = new Set(choice.criteria ?? []);
  const covered = item.acceptance.every((_, index) => criteria.has(index));
  const basis = Boolean(choice.evidenceRefs?.length && choice.changeFromPrevious?.trim() && choice.verification?.trim());
  if (!covered || !basis) return { ok: false, reason: 'criteria' };
  return { ok: true };
}
