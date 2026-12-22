/**
 * A decision or insight finding reaches the person as a card (a question, a Roadmap proposal), so its
 * text must read in the task's language and in plain words: a non-developer has to understand what
 * was noticed and why it matters, without file paths, code names or section numbers.
 */
import { describe, expect, it } from 'vitest';
import { KIND_RULES } from '../src/workflow/prompts.ts';

describe('what the person reads from a review', () => {
  const rules = KIND_RULES.join('\n');

  it('asks for decision and insight text in the task’s language', () => {
    expect(rules).toMatch(/write every finding's "summary", "evidence" and "fix" in the language of the task description/);
  });

  it('asks for plain words and keeps technical references in location', () => {
    expect(rules).toMatch(/plain words a non-developer can follow/);
    expect(rules).toMatch(/file paths, code names and section numbers belong in "location"/i);
  });
});
