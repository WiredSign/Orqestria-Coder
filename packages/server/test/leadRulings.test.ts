import { describe, expect, it } from 'vitest';
import { aggregate, type Finding, type StoredReview } from '../src/workflow/reviews.ts';
import { checkRulings, openFindingsPrompt } from '../src/workflow/leadRulings.ts';

// A finance team's export work item: the reviewers of a narrow step keep asking for the whole feature.
const vatColumn: Finding = { severity: 'major', location: 'export/invoices.ts:40', evidence: 'The VAT breakdown column is missing from the CSV export', fix: 'Add the VAT breakdown column' };
const pdfLayout: Finding = { severity: 'major', location: 'export/pdf.ts:12', evidence: 'The PDF layout does not match the brand template', fix: 'Use the brand template' };
const review = (findings: Finding[]): StoredReview => ({ reviewerAgentId: 'reviewer', provider: 'codex', verdict: 'changes_requested', summary: '', findings, artifactHash: 'frozen' });

describe('the lead rules on findings that keep a round circling', () => {
  it('lets a finding the lead ruled out of this step pass as a note, while the others still block', () => {
    const outcome = aggregate([review([vatColumn, pdfLayout])], 1, undefined, 'balanced', { ruled: [{ ...vatColumn, ruled: 'later' }] });
    expect(outcome.findings.map((f) => f.location)).toEqual(['export/pdf.ts:12']);
    expect(outcome.smaller).toEqual([expect.objectContaining({ location: 'export/invoices.ts:40', ruled: 'later' })]);
    const cleared = aggregate([review([vatColumn])], 1, undefined, 'balanced', { ruled: [{ ...vatColumn, ruled: 'reject' }] });
    expect(cleared.blocking).toBe(false);
  });

  it('shows the lead the circling step\'s own mandate, so a finding asking for work the step excludes can go later', () => {
    // A localisation step of a docs site: its rules forbid touching the source, the reviewers ask for source edits.
    const prompt = openFindingsPrompt([vatColumn], true, { title: 'Translation', goal: 'Translate the changed pages into German.', rubric: ['The English source is not changed', 'Every changed page has a German version'] });
    expect(prompt).toContain('Translation');
    expect(prompt).toContain('Translate the changed pages into German.');
    expect(prompt).toContain('The English source is not changed');
    expect(prompt).toContain('F1: export/invoices.ts:40');
  });

  it('checks a ruling against what the work item keeps: an acceptance criterion moves only to a later step, never away', () => {
    const open: Finding[] = [{ ...vatColumn, criterion: 2 }, pdfLayout];
    expect(checkRulings(open, [{ finding: 'F1', ruling: 'later', reason: 'The export step builds the column' }], { laterStep: true })).toEqual({ ok: true, ruled: [{ ...open[0]!, ruled: 'later', reason: 'The export step builds the column' }] });
    expect(checkRulings(open, [{ finding: 'F1', ruling: 'reject', reason: 'Not needed' }], { laterStep: true })).toEqual({ ok: false });
    expect(checkRulings(open, [{ finding: 'F2', ruling: 'later', reason: 'Design step' }], { laterStep: false })).toEqual({ ok: false });
    expect(checkRulings(open, [{ finding: 'F3', ruling: 'reject', reason: 'Wrong' }], { laterStep: true })).toEqual({ ok: false });
    expect(checkRulings(open, [{ finding: 'F2', ruling: 'reject', reason: 'The template is out of scope per the brief' }], { laterStep: false })).toMatchObject({ ok: true });
  });
});
