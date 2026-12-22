import { describe, expect, it } from 'vitest';
import { leadRevisionGuidance, reviewHistoryBlock, sameFinding, type EarlierReview } from '../src/workflow/reviewHistory.ts';
import type { Finding, StoredReview } from '../src/workflow/reviews.ts';

const f = (severity: Finding['severity'], location: string, evidence: string): Finding => ({ severity, location, evidence, fix: 'do it' });

/** Two reviewers raising the same two points every round, escalating one of them (2026-10-29). */
const rounds: EarlierReview[] = [
  { round: 1, reviewerId: 'yara', reviewerName: 'Yara', verdict: 'changes_requested', findings: [
    f('minor', 'ROADMAP CHECKS / d76541c4', 'The browser check does not set a 375px viewport and never opens the mobile sheet.'),
  ] },
  { round: 1, reviewerId: 'permit', reviewerName: 'Permit', verdict: 'approved', findings: [] },
  { round: 2, reviewerId: 'yara', reviewerName: 'Yara', verdict: 'changes_requested', findings: [
    f('major', 'README.md / Approval', 'The README still says the approval by Yara is pending.'),
  ] },
  { round: 2, reviewerId: 'permit', reviewerName: 'Permit', verdict: 'changes_requested', findings: [
    f('major', 'ROADMAP CHECKS / d76541c4', 'The browser check still does not set the 375px viewport and does not open the mobile sheet.'),
    f('major', 'README.md / Approval', 'README still records the approval by Yara as pending.'),
  ] },
];

describe('reviewHistoryBlock', () => {
  it('lists every reviewer\'s earlier findings per round, most recent first, with name, severity, location and evidence', () => {
    const block = reviewHistoryBlock(rounds, { reviewerId: 'yara' });
    expect(block.indexOf('Round 2')).toBeLessThan(block.indexOf('Round 1'));
    expect(block).toContain('Permit (changes_requested): [major] README.md / Approval: README still records the approval by Yara as pending.');
    expect(block).toContain('Yara (you, changes_requested): [major] README.md / Approval');
    expect(block).toContain('Permit: approved, no findings');
    expect(block).toContain('The author does not mark findings as fixed');
    expect(block).toMatch(/must not be raised to a higher severity unless the change made it worse/);
  });

  it('marks a point another reviewer already raised, and shows when it was escalated', () => {
    const block = reviewHistoryBlock(rounds, { reviewerId: 'permit' });
    const viewport = block.split('\n').find((l) => l.startsWith('- Permit') && l.includes('375px'))!;
    expect(viewport).toContain('same point as Yara in round 1, raised from minor');
    const readme = block.split('\n').find((l) => l.startsWith('- Permit') && l.includes('README'))!;
    expect(readme).toContain('same point as Yara in round 2');
    expect(readme).not.toContain('raised from');
    // The first time a point is raised it carries no mark.
    expect(block.split('\n').find((l) => l.startsWith('- Yara') && l.includes('README'))).not.toContain('same point');
  });

  it('keeps the newest rounds and says what it left out when the history is too long', () => {
    const many: EarlierReview[] = Array.from({ length: 12 }, (_, i) => ({
      round: i + 1, reviewerId: 'yara', reviewerName: 'Yara', verdict: 'changes_requested',
      findings: [f('major', `file${i + 1}.ts:1`, `${'Long evidence about a distinct problem number '.repeat(10)}${i + 1}`)],
    }));
    const block = reviewHistoryBlock(many, { reviewerId: 'permit', maxChars: 1500 });
    expect(block.length).toBeLessThan(2500);
    expect(block).toContain('Round 12');
    expect(block).not.toContain('Round 1:');
    expect(block).toMatch(/older finding\(s\) of \d+ round\(s\) left out/);
    // Evidence is cut to one line.
    expect(block).not.toMatch(/problem number 12\n.*problem number/);
    for (const line of block.split('\n').filter((l) => l.startsWith('- '))) expect(line.length).toBeLessThan(400);
  });

  it('is empty without earlier reviews', () => {
    expect(reviewHistoryBlock([], { reviewerId: 'yara' })).toBe('');
  });
});

describe('sameFinding', () => {
  it('matches a reworded point at the same place, not a different point', () => {
    const [a] = rounds[0]!.findings;
    const [b, c] = rounds[3]!.findings;
    expect(sameFinding(a!, b!)).toBe(true);
    expect(sameFinding(a!, c!)).toBe(false);
  });

  it('matches a point reworded at the same place when the asked fix agrees (2026-10-29: 0.18 evidence overlap)', () => {
    const earlier = { severity: 'minor' as const, location: 'AUTHOR ROADMAP CHECKS: d76541c4-45b3-4c19', evidence: 'A korábban kért pontosítás továbbra is hiányzik: a böngészős ellenőrzés csak login:true értéket ad, nem nevezi meg a 375 px-es nézetet.', fix: 'Állíts be 375 px szélességet, és ellenőrizd a mobil menü megnyitását.' };
    const later = { severity: 'major' as const, location: 'ROADMAP CHECKS / d76541c4-45b3-4c19', evidence: 'A korábbi javítási kérés kifejezetten 375 px nézetet és a mobil sheet megnyitását írta elő; sem nézetméretet nem állít, sem sheetet nem nyit.', fix: 'Az ellenőrzés állítson 375 px széles nézetet, és nyissa meg a mobil menüt.' };
    expect(sameFinding(earlier, later)).toBe(true);
  });

  it('keeps two different problems in one file apart', () => {
    expect(sameFinding(
      f('major', 'src/report.ts:35', 'The token leaks into the request body.'),
      f('major', 'src/report.ts:120', 'The retry loop never stops on a 500.'),
    )).toBe(false);
  });
});

describe('leadRevisionGuidance', () => {
  const importIssue = { ...f('major', 'import', 'Decimals lost on import'), criterion: 2 };
  const reviewed: StoredReview = {
    artifactHash: 'current', reviewerAgentId: 'v', provider: 'codex', summary: 'review',
    verdict: 'changes_requested', findings: [importIssue], verified: [1, 2, 1, 0, 7],
  };
  const input = {
    criteria: 4, artifactHash: 'current', findings: [importIssue], previousFindings: [],
    reviews: [reviewed], retryAfterBlock: false,
  };
  it('only carries explicit, in-range and uncontested checks of this artifact', () => {
    const guide = leadRevisionGuidance({ ...input, reviews: [
      reviewed, { ...reviewed, verified: [3, 4], verdict: 'invalid' },
      { ...reviewed, verified: [3], artifactHash: 'older' },
      { ...reviewed, verified: [4], verdict: 'rejected' },
      { ...reviewed, verified: [3], findings: [{ ...importIssue, criterion: 3 }] },
    ] });
    expect(guide).toBe('Repair #2. Preserve #1 (previously verified, recheck after editing).');
    expect(leadRevisionGuidance({ ...input, reviews: [{ ...reviewed, artifactHash: 'older' }] })).toBe('');
    expect(leadRevisionGuidance({ ...input, reviews: [{ ...reviewed, verified: undefined }] })).toBe('Repair #2.');
  });

  it('recognises a valid reviewer reference even without numbered criteria, never from a stale retry or prose', () => {
    const previousFindings = [f('major', 'permissions', 'Revoked grant still works')];
    const guide = (repeats: string, retryAfterBlock = false) => {
      const findings = [{ ...f('major', 'policy', 'F1'), repeats }];
      return leadRevisionGuidance({ ...input, findings, previousFindings, retryAfterBlock,
        reviews: [{ ...reviewed, findings, verified: [] }] });
    };
    expect(guide('F1')).toContain('Change approach');
    expect(guide('F1', true)).toBe('');
    expect(guide('F2')).toBe('');
    expect(guide('')).toBe('');
  });

  it('does not turn a minor note, a different criterion or a resumed repair into a repeat', () => {
    for (const previous of [{ ...importIssue, severity: 'minor' as const }, { ...importIssue, criterion: 1 }]) {
      expect(leadRevisionGuidance({ ...input, previousFindings: [previous] })).not.toContain('Change approach');
    }
    expect(leadRevisionGuidance({ ...input, previousFindings: [importIssue], retryAfterBlock: true })).not.toContain('Change approach');
  });
});
