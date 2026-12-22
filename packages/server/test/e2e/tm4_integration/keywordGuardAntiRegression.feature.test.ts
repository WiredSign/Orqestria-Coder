/**
 * The keyword guard holds on the server code: no new word list, a fresh baseline, a structured verdict from the
 * recovery ladder, and `// keyword-ok:` marks accepted on machine text.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanKeywords } from '../../keywordScan.ts';
import {
  ladderVerdict,
  type LadderState,
  type LadderClass,
} from '../harness.ts';

const SRC = fileURLToPath(new URL('../../../src/', import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL('../../keywordGuard.baseline.json', import.meta.url));

function minus(a: readonly string[], b: readonly string[]): string[] {
  const left = [...b];
  return a.filter((entry) => {
    const at = left.indexOf(entry);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

describe('Feature 17: Keyword Guard & Anti-Regression (Tier 1 Feature Coverage)', () => {
  it('TC-T1-F17-01: Zero Unauthorized Keyword Regexes in Server Code', () => {
    const sources = (readdirSync(SRC, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .sort();

    const found = sources.flatMap((file) =>
      scanKeywords(readFileSync(join(SRC, file), 'utf8')).map(
        (f) => `${relative(SRC, join(SRC, file))}: /${f.body}/`,
      ),
    );

    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as string[];
    const violations = minus(found, baseline);

    expect(
      violations,
      'New word list regexes detected over prose in src/ without // keyword-ok: <why>',
    ).toEqual([]);
  });

  it('TC-T1-F17-02: Keyword Baseline Exact Freshness', () => {
    const sources = (readdirSync(SRC, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .sort();

    const found = sources.flatMap((file) =>
      scanKeywords(readFileSync(join(SRC, file), 'utf8')).map(
        (f) => `${relative(SRC, join(SRC, file))}: /${f.body}/`,
      ),
    );

    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as string[];
    const staleEntries = minus(baseline, found);

    expect(staleEntries, 'Stale entries found in keywordGuard.baseline.json').toEqual([]);
  });

  it('TC-T1-F17-04: Structured Enum Decision Assertion in Recovery Ladder', () => {
    const ladder: LadderState = { causes: {} };
    const verdict = ladderVerdict(ladder, 'cause:test', 'repair', 1000, 0);

    const validVerdicts = ['go', 'change_class', 'person'];
    expect(validVerdicts).toContain(verdict);
  });


  it('TC-T1-F17-06: Valid // keyword-ok: Annotations on Machine Text', () => {
    // A sample machine regex with valid comment passes keywordScan
    const codeWithValidAnnotation = `
      // keyword-ok: git CLI status parsing
      const statusRegex = /(?:modified|untracked|renamed|deleted)/i;
    `;
    const findings = scanKeywords(codeWithValidAnnotation);
    expect(findings).toEqual([]);
  });
});
