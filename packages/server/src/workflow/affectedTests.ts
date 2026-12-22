/**
 * The tests a change touches, named by whoever made it. A step's check runs the affected tests and not the whole
 * suite (testCommand.ts selectTestCommand), but which tests a change touches is not something a rule over file names
 * can tell for every language and runner: the developer that wrote the change knows. It ends its reply with one
 * `orqestria-affected-tests` block naming one command, and the host runs it as fast feedback before review, in its
 * own sandbox with its own time limit. Final verification retains the project's selected command; an author's
 * passing command does not establish coverage of every acceptance criterion. The project's own affected command
 * (settings.testCommandAffected) wins when a person set one; an explicit full check is preserved.
 */
import type { BlockShape } from './blockRetry.ts';

export const AFFECTED_TESTS_FENCE = 'orqestria-affected-tests';
/** The block as the lead prompt shows it. */
export const AFFECTED_TESTS_BLOCK: BlockShape = { fence: AFFECTED_TESTS_FENCE, example: '{"argv": ["the runner", "its arguments", "path/to/changed.test"], "covers": "What these tests check, in one sentence"}' };

const MAX_ARGS = 50;
const MAX_ARG_CHARS = 300;

export interface AffectedTests {
  /** The command as an argument list: no shell reads it. */
  argv: string[];
  covers: string;
}

/** The last `orqestria-affected-tests` block of a lead's answer; null when there is none or it names no usable command. */
export function extractAffectedTests(answer: string): AffectedTests | null {
  const fence = new RegExp(`\`\`\`${AFFECTED_TESTS_FENCE}[ \\t]*\\n([\\s\\S]*?)\`\`\``, 'g');
  const last = [...answer.matchAll(fence)].at(-1);
  if (!last) return null;
  let json: unknown;
  try {
    json = JSON.parse(last[1]!);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const v = json as Record<string, unknown>;
  if (!Array.isArray(v.argv) || v.argv.length < 1 || v.argv.length > MAX_ARGS) return null;
  if (!v.argv.every((arg): arg is string => typeof arg === 'string' && arg.length > 0 && arg.length <= MAX_ARG_CHARS)) return null;
  return { argv: v.argv, covers: typeof v.covers === 'string' ? v.covers.trim().slice(0, 500) : '' };
}

/** How a lead names the tests of its change; for the lead prompt of a step whose check runs the affected tests. */
export function affectedTestsLines(): string {
  return `For fast feedback before review, name the tests your change touches: end your reply with one fenced block \`\`\`${AFFECTED_TESTS_FENCE} holding ${AFFECTED_TESTS_BLOCK.example}. Name one command, as an argument list, that covers the changed behavior and finishes in a few minutes; Orqestria runs it itself. This does not replace final verification with the project's selected command, including its configured affected check. A matching command on the unchanged revision is reused. Without this block the project's selected check runs before review.`;
}
