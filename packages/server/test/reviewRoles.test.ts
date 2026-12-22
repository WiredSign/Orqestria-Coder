import { describe, expect, it } from 'vitest';
import { extractSpec } from '../src/chatTasks.ts';
import { evidenceGapDetails, reviewRoles, seatReviewRoles, type AcceptanceCheck, type Evidence } from '../src/workflow/evidence.ts';

const review = (by: string, roles?: string[]): Evidence => ({ kind: 'review', criterion: 0, ref: by, runId: 'r1', by, at: '2026-12-20T00:00:00.000Z', ...(roles ? { roles } : {}) });
const pair: AcceptanceCheck[] = [{ kind: 'review', role: 'Data protection' }, { kind: 'review', role: 'Usability' }];
const gaps = (checks: AcceptanceCheck[], evidence: Evidence[]) => evidenceGapDetails({ acceptance: ['The patient form works'], acceptanceChecks: [checks], evidence }, 'r1');

describe('a criterion two experts must check', () => {
  it('is not proven by one review that says nothing about whose check it was', () => {
    expect(gaps(pair, [review('Nova')])).toEqual([{ criterion: 0, missing: pair }]);
  });

  it('needs the check of each role, and names the one still missing', () => {
    expect(gaps(pair, [review('Nova', ['Data protection'])])).toEqual([{ criterion: 0, missing: [pair[1]] }]);
    expect(gaps(pair, [review('Nova', ['Data protection']), review('Leo', [' usability '])])).toEqual([]);
  });

  it('takes a review by the reviewer the role names, also one stored before roles were recorded', () => {
    const named: AcceptanceCheck[] = [{ kind: 'review', role: 'Atlas' }, { kind: 'review', role: 'Cleo' }];
    expect(gaps(named, [review('Atlas')])).toEqual([{ criterion: 0, missing: [named[1]] }]);
    expect(gaps(named, [review('Atlas'), review('Cleo')])).toEqual([]);
  });

  it('leaves a criterion with one role, or none, to any independent review', () => {
    expect(gaps([pair[0]!], [review('Nova')])).toEqual([]);
    expect(gaps([{ kind: 'review' }, pair[0]!], [review('Nova')])).toEqual([]);
  });
});

describe('who does which expert check', () => {
  const nova = { id: 'n', name: 'Nova', role: 'Tester' };
  const leo = { id: 'l', name: 'Leo', role: 'usability' };
  it('gives a role to the reviewer it names first, then the rest in order', () => {
    expect(seatReviewRoles(pair, [leo, nova], 'l')).toEqual(['Usability']);
    expect(seatReviewRoles(pair, [leo, nova], 'n')).toEqual(['Data protection']);
  });
  it('covers every role when the team has fewer reviewers, and gives an extra one a second look', () => {
    expect(seatReviewRoles(pair, [nova], 'n')).toEqual(['Data protection', 'Usability']);
    const third = { id: 't', name: 'Tia', role: 'Writer' };
    for (const seat of [leo, nova, third]) expect(seatReviewRoles(pair, [leo, nova, third], seat.id)?.length).toBeGreaterThan(0);
  });
  it('says nothing where no split is needed', () => {
    expect(seatReviewRoles([{ kind: 'test' }, pair[0]!], [nova, leo], 'n')).toBeUndefined();
    expect(reviewRoles([pair[0]!, { kind: 'review', role: 'data  PROTECTION' }])).toEqual(['Data protection']);
  });
});

describe('merging a serial plan', () => {
  const spec = (parts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => extractSpec(`\`\`\`orqestria-task-spec\n${JSON.stringify({
    title: 'Ledger export', description: 'For the accountant.', acceptance: ['The export matches the ledger'], roadmap: { kind: 'not_product', reason: 'test' }, weight: 'normal', weightReason: 'x', ...extra,
    subtasks: parts.map((part, i) => ({ title: `Step ${i}`, description: `Do ${i}`, acceptance: ['The export matches the ledger'], lead: { agent: ['Aria', 'Orion', 'Dex'][i] }, reviewers: [{ agent: 'Maya' }], dependsOn: i ? [i - 1] : [], ...part })),
  })}\n\`\`\``).spec!;

  it('keeps every check the steps asked of the same outcome', () => {
    const merged = spec([{ acceptanceChecks: [[{ kind: 'test' }]] }, { acceptanceChecks: [[{ kind: 'preview' }, { kind: 'test' }]] }, { acceptanceChecks: [[{ kind: 'person', confirm: 'Hand it over' }]] }]);
    expect(merged.subtasks).toEqual([]);
    expect(merged.acceptanceChecks).toEqual([[{ kind: 'test' }, { kind: 'preview' }, { kind: 'person', confirm: 'Hand it over' }]]);
  });

  it('keeps the steps when one outcome cannot hold all their checks', () => {
    const many = (from: number) => ({ acceptanceChecks: [[{ kind: 'review', role: `Area ${from}` }, { kind: 'review', role: `Area ${from + 1}` }]] });
    expect(spec([many(0), many(2), many(4)]).subtasks).toHaveLength(3);
  });

  it('keeps the steps when the merged task cannot seat every named reviewer', () => {
    const by = (...names: string[]) => ({ reviewers: names.map((agent) => ({ agent })) });
    expect(spec([by('Maya', 'Nova'), by('Leo'), by('Cleo')]).subtasks).toHaveLength(3);
    expect(spec([by('Maya', 'Nova'), by('Leo'), by('Maya')]).subtasks).toEqual([]);
  });

  it('names the one lead as responsible for every area, and keeps the steps when an area would lose its reviewer', () => {
    const row = (owner: string, reviewer: string) => ({ area: 'Data model', owner, reviewer, evidence: 'Checked records' });
    expect(spec([{}, {}, {}], { responsibilities: [row('Aria', 'Maya')] }).responsibilities).toEqual([row('Dex', 'Maya')]);
    expect(spec([{ reviewers: [{ agent: 'Dex' }] }, {}, {}], { responsibilities: [row('Aria', 'Dex')] }).subtasks).toHaveLength(3);
  });
});

describe('the responsibility table', () => {
  const spec = (responsibilities: unknown) => extractSpec(`\`\`\`orqestria-task-spec\n${JSON.stringify({
    title: 'Dosage calculator', description: 'x', acceptance: ['Doses are right'], roadmap: { kind: 'not_product', reason: 'test' }, lead: { agent: 'Aria' }, reviewers: [{ agent: 'Maya' }], subtasks: [], responsibilities,
  })}\n\`\`\``).spec!;
  const row = { area: 'Clinical rules', owner: 'aria', reviewer: 'Maya', evidence: 'Worked examples' };
  it('shows only what the plan assigns: a lead, another teammate who reviews that part', () => {
    expect(spec([row]).responsibilities).toEqual([row]);
    expect(spec([{ ...row, reviewer: 'Aria' }, { ...row, reviewer: 'Nova' }, { ...row, owner: 'Maya' }, { area: 'x' }, null]).responsibilities).toBeUndefined();
    expect(spec('none').responsibilities).toBeUndefined();
  });
});
