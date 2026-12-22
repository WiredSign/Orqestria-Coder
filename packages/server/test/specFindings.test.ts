/**
 * A finding the reviewer says the brief caused (cause spec) is attributed to whoever wrote the quoted text,
 * only when the quote is really in what the work was given (handoff lessons design, step 1).
 */
import { describe, expect, it } from 'vitest';
import { parseReview, type Finding } from '../src/workflow/reviews.ts';
import { verifySpecFindings, type SpecInputs } from '../src/workflow/specFindings.ts';
import { KIND_RULES } from '../src/workflow/prompts.ts';

const finding = (extra: Partial<Finding>): Finding => ({ severity: 'major', kind: 'fix', location: 'contract.md', evidence: 'e', fix: 'f', ...extra });

// A contract template task, not the UI example the design started from.
const inputs: SpecInputs = {
  task: { text: 'Contract template for suppliers\nThe deadline is 30 days\nfrom the order.\nAcceptance: every clause numbered', author: 'leo' },
  documents: [{ path: 'docs/project-run/research.md', content: 'Archiving moves closed records to the archive table.', author: 'mira' }],
  findings: [{ text: 'migration.sql\nOld rows must be archived before the cut-over.\nArchive them.', author: 'rev-1' }],
};

describe('the spec cause', () => {
  it('survives parsing with its gap and quote, and a model cannot name the author itself', () => {
    const review = parseReview(JSON.stringify({ verdict: 'changes_requested', summary: 's', findings: [
      { severity: 'major', cause: 'spec', specGap: 'ambiguous', specQuote: 'The deadline is 30 days', specSource: { kind: 'task_spec', author: 'me' }, location: 'a', evidence: 'b', fix: 'c' },
    ] }))!;
    const [parsed] = review.findings;
    expect(parsed!.cause).toBe('spec');
    expect(parsed!.specGap).toBe('ambiguous');
    expect(parsed!.specQuote).toBe('The deadline is 30 days');
    expect(parsed!).not.toHaveProperty('specSource');
  });

  it('is explained to the reviewer', () => {
    expect(KIND_RULES.join('\n')).toContain('spec when the work deviated because the brief');
  });
});

describe('verifySpecFindings', () => {
  it('gives an ambiguous quote of the task text to the brief author, line breaks aside', () => {
    const [checked] = verifySpecFindings([finding({ cause: 'spec', specGap: 'ambiguous', specQuote: 'The deadline is 30 days from the order.' })], inputs);
    expect(checked!.cause).toBe('spec');
    expect(checked!.specSource).toEqual({ kind: 'task_spec', author: 'leo' });
  });

  it('gives a quote of a stage document to that document’s author', () => {
    const [checked] = verifySpecFindings([finding({ cause: 'spec', specGap: 'ambiguous', specQuote: 'Archiving moves closed records' })], inputs);
    expect(checked!.specSource).toEqual({ kind: 'document', author: 'mira', path: 'docs/project-run/research.md' });
  });

  it('gives a quote of an earlier finding to its reviewer', () => {
    const [checked] = verifySpecFindings([finding({ cause: 'spec', specGap: 'wrong', specQuote: 'Old rows must be archived before the cut-over.' })], inputs);
    expect(checked!.specSource).toEqual({ kind: 'finding', author: 'rev-1' });
  });

  it('makes a quote found nowhere uncertain, without an author', () => {
    const [checked] = verifySpecFindings([finding({ cause: 'spec', specGap: 'ambiguous', specQuote: 'The deadline is 60 working days' })], inputs);
    expect(checked!.cause).toBe('uncertain');
    expect(checked!.specSource).toBeUndefined();
  });

  it('does not attribute a quote too short to point at one sentence', () => {
    const [checked] = verifySpecFindings([finding({ cause: 'spec', specGap: 'ambiguous', specQuote: 'is 30 days' })], inputs);
    expect(checked!.cause).toBe('uncertain');
  });

  it('gives a missing point to the brief author, and to nobody when a person wrote the brief', () => {
    const [missing] = verifySpecFindings([finding({ cause: 'spec', specGap: 'missing', evidence: 'Nothing said whether archiving deletes or moves rows.' })], inputs);
    expect(missing!.specSource).toEqual({ kind: 'task_spec', author: 'leo' });
    const [byPerson] = verifySpecFindings([finding({ cause: 'spec', specGap: 'missing' })], { ...inputs, task: { ...inputs.task, author: null } });
    expect(byPerson!.cause).toBe('spec');
    expect(byPerson!.specSource).toBeUndefined();
  });

  it('reads a quote without a gap as ambiguous, and a wrong one without a quote as uncertain', () => {
    const [quoted] = verifySpecFindings([finding({ cause: 'spec', specQuote: 'every clause numbered' })], inputs);
    expect(quoted!.specGap).toBe('ambiguous');
    expect(quoted!.specSource?.author).toBe('leo');
    const [unquoted] = verifySpecFindings([finding({ cause: 'spec', specGap: 'wrong' })], inputs);
    expect(unquoted!.cause).toBe('uncertain');
  });

  it('leaves every other finding as it is', () => {
    const code = finding({ cause: 'code', specQuote: 'The deadline is 30 days' });
    expect(verifySpecFindings([code], inputs)).toEqual([code]);
  });
});
