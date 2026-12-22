/**
 * The teammates a work item's description names ("A rész végén Cleo vezeti a lezárást"): a task
 * obligation only they can meet. The runtime seats them as reviewers (orchestrator.ts), the final
 * review treats a finding about their missing action as a decision (reviews.ts), and a recovery may
 * drop the sentence that names them (chat.ts). Names are matched as whole words, case-sensitively:
 * agent names are proper names in every language the product speaks.
 */

export interface NamedAgent { id: string; name: string }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wholeWord = (name: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escape(name)}(?=$|[^\\p{L}\\p{N}_])`, 'u');

/** The agents the text names, in order of first mention, each once. */
export function namedTeammates<A extends NamedAgent>(description: string, agents: ReadonlyArray<A>): A[] {
  const found = agents.flatMap((agent) => {
    const match = wholeWord(agent.name).exec(description);
    return match ? [{ agent, at: match.index + match[0].indexOf(agent.name) }] : [];
  });
  return found.sort((a, b) => a.at - b.at).map(({ agent }) => agent);
}

/** The first sentence that names the teammate, trimmed; null when none does. */
export function sentenceNaming(description: string, name: string): string | null {
  const sentences = description.split(/(?<=[.!?])\s+/);
  const pattern = wholeWord(name);
  return sentences.map((sentence) => sentence.trim()).find((sentence) => pattern.test(sentence)) ?? null;
}
