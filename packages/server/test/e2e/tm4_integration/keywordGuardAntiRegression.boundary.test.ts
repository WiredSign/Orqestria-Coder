/**
 * Tier 2 (Boundary & Corner Cases): Keyword Guard & Anti-Regression (Feature 17)
 *
 * Validates edge cases and boundary conditions for:
 * - TC-T2-F17-01: Multilingual Prose Word List Regex Detection (HU/DE)
 * - TC-T2-F17-02: Incomplete // keyword-ok: Comment Rejection
 * - TC-T2-F17-03: Arithmetic Division False Positive Avoidance
 * - TC-T2-F17-04: Markdown Code Fences & Escaped Patterns Ignored
 * - TC-T2-F17-05: Array Enum with as const vs Unfreezed Word Array
 * - TC-T2-F17-06: Block Comment Word List Suppression
 *
 * Complies with AGENTS.md: zero keyword regexes over prose, universal mechanisms.
 */
import { describe, it, expect } from 'vitest';
import { scanKeywords } from '../../keywordScan.ts';

describe('Feature 17: Keyword Guard & Anti-Regression (Tier 2 Boundary & Corner Cases)', () => {
  it('TC-T2-F17-01: Multilingual Prose Word List Regex Detection (HU/DE)', () => {
    // Hungarian prose word list with >=4 alternatives
    const huCode = `const HU_PROSE = /(?:elakadás|újratervezés|felmérés|figyelő)/i;`;
    const huFindings = scanKeywords(huCode);
    expect(huFindings.length).toBeGreaterThanOrEqual(1);

    // German prose word list with >=4 alternatives
    const deCode = `const DE_PROSE = /(?:stornierung|neustart|abbruch|widerruf)/i;`;
    const deFindings = scanKeywords(deCode);
    expect(deFindings.length).toBeGreaterThanOrEqual(1);
  });

  it('TC-T2-F17-02: Incomplete // keyword-ok: Comment Rejection', () => {
    // Empty keyword-ok comment without substantive explanation
    const blankAnnotation = `
      // keyword-ok:
      const PROSE_REGEX = /(?:apple|banana|cherry|orange)/i;
    `;
    const findings = scanKeywords(blankAnnotation);
    expect(findings.length).toBe(1);
  });

  it('TC-T2-F17-03: Arithmetic Division False Positive Avoidance', () => {
    // Code with multiple consecutive division operators must not be mistaken for regex
    const mathCode = `
      const result = total / count / ratio / scale;
      const avg = sum / size;
    `;
    const findings = scanKeywords(mathCode);
    expect(findings).toEqual([]);
  });

  it('TC-T2-F17-04: Markdown Code Fences & Escaped Patterns Ignored', () => {
    // Markdown fences or literal delimiter checks
    const fenceCode = `
      const fence = /^(\\s*)(\`\`\`|~~~)/;
    `;
    const findings = scanKeywords(fenceCode);
    expect(findings).toEqual([]);
  });

  it('TC-T2-F17-05: Array Enum with "as const" vs Unfreezed Word Array', () => {
    // 'as const' defines a frozen literal union enum, which is permitted
    const asConstCode = `
      export const ROLES = ['designer', 'architect', 'auditor', 'tester', 'implementer'] as const;
    `;
    const constFindings = scanKeywords(asConstCode);
    expect(constFindings).toEqual([]);

    // Unfreezed mutable array of >=6 words is flagged as heuristic keyword list
    const unfreezedCode = `
      const words = ['cancel', 'abort', 'terminate', 'stop', 'halt', 'restart'];
    `;
    const unfreezedFindings = scanKeywords(unfreezedCode);
    expect(unfreezedFindings.length).toBeGreaterThanOrEqual(1);
  });

  it('TC-T2-F17-06: Block Comment Word List Suppression', () => {
    // Word lists commented out inside block comments are ignored
    const commentedCode = `
      /*
        Deprecated keyword regex:
        const OLD = /(?:red|green|blue|yellow)/i;
      */
      const cleanEnum = 'active';
    `;
    const findings = scanKeywords(commentedCode);
    expect(findings).toEqual([]);
  });
});
