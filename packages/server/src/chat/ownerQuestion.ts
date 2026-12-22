/** The card of a lead's own question for the owner (blockReasons.ts `lead_question` with class owner). */
import { m, type Locale } from '@orqestria/i18n';
import type { UnblockChoice } from '../chatTasks.ts';
import { withLocale } from '../locale.ts';
import type { PersonChoice } from '../workflow/expertMcp.ts';

/**
 * What the person reads of the question: what is to be decided with what is at stake, then the lead's own answers, written
 * for the person (expertMcp.ts personChoicesSchema): the one the lead would take first, with its reason, then the others,
 * then leaving it to the team, which says the answer it goes on with. All in the language of the person who decides.
 * A question from before the lead named its pick stars nothing and leaves the team the simplest way; one stored without
 * answers gets the card's general ways (blockReasons.ts).
 */
export function ownerCard(asked: { question: string; matters?: string; choices?: PersonChoice[] }, locale: Locale): { why: string; choices: UnblockChoice[] } {
  const why = [asked.question, asked.matters].filter(Boolean).join(' ');
  const answers = asked.choices ?? [];
  if (!answers.length) return { why, choices: [] };
  const pick = answers.find((choice) => choice.recommend);
  const answer = (choice: PersonChoice) => (choice.means ? `${choice.label}: ${choice.means}` : choice.label);
  return { why, choices: withLocale(locale, () => [
    ...[...(pick ? [pick] : []), ...answers.filter((choice) => choice !== pick)].map((choice) => {
      const reason = [choice.means, choice === pick ? m.task_recovery_choice_recommended({ why: choice.recommend! }) : ''].filter(Boolean).join(' ');
      return { label: choice.label, instruction: answer(choice), ...(reason ? { reason } : {}), ...(choice === pick ? { recommended: true as const } : {}) };
    }),
    pick
      ? { label: m.task_recovery_choice_team_takes(), instruction: m.task_recovery_choice_team_takes_instruction({ answer: answer(pick) }), reason: m.task_recovery_choice_team_takes_hint({ choice: pick.label }) }
      : { label: m.task_recovery_choice_team_decide(), instruction: m.task_recovery_choice_team_decide_instruction(), reason: m.task_recovery_choice_team_decide_hint() },
  ]) };
}
