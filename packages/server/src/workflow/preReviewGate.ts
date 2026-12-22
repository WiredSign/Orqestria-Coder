/**
 * Pre-Review syntactic fast gate: a sub-millisecond deterministic check on the unified diff of a
 * code change before running the test suite or dispatching LLM reviewers. Catches:
 * 1. Added Git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in any file.
 * 2. Focused test calls (`.only(`, `fit(`, `fdescribe(`) added in test files.
 * 3. Unconditional test skips (`.skip(`, `.todo(`, `xit(`, `xdescribe(`, `xtest(`, `@pytest.mark.skip`,
 *    `#[ignore]`, `t.Skip(`) net-added in test files.
 * 4. Assertion sabotage / assertion-drop in test files: tautological assertions (`expect(true).toBe(true)`),
 *    assertions commented out in place of removed assertions, or a test block whose assertions were
 *    all deleted leaving zero surviving assertions in the hunk.
 */
import type { Finding } from './reviews.ts';

// keyword-ok: test file path conventions
export const TEST_FILE_PATH = /(^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|Test\.php$|_test\.(?:go|py|rs)$|(?:^|\/)test_[^/]+\.py$/;

// keyword-ok: test runner focus syntax in unified diff
const TEST_FOCUS_LINE = /^\s*(?:(?:describe|it|test|suite|context)\.only\s*\(|(?:fit|fdescribe)\s*\()/;

// keyword-ok: test runner skip syntax in unified diff
const TEST_SKIP_LINE = /^\s*(?:(?:describe|it|test|suite|context)\.(?:skip|todo)\s*\(|(?:xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip(?!if)\b|#\[ignore\b|t\.Skip\s*\()/;

// keyword-ok: test declaration syntax in unified diff
const TEST_DECL_LINE = /^\s*(?:(?:describe|it|test|suite|context)\s*\(|def\s+test_\w+\s*\(|func\s+Test\w+\s*\(|#\[(?:tokio::)?test\b)/;

// keyword-ok: test assertion syntax in unified diff
const ASSERTION_LINE = /\b(?:expect(?:\.[A-Za-z_]\w*)*|assert(?:_[a-z0-9_]+|[A-Z]\w*|\.[A-Za-z_]\w*)*)\s*\(|\bassert(?:_eq|_ne|_matches)?!\s*\(|\bassert\s+[^\s(;]|(?:->|\.)(?:assert\w*|toBe\w*|toEqual|toStrictEqual|toMatch\w*|toThrow\w*|toHave\w*|should)\s*\(/;

// keyword-ok: tautological assertion syntax in unified diff
const TAUTOLOGY_LINE = /^\s*(?:(?:await\s+)?expect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe\s*\(\s*(?:true|1)\s*\)|toBeTruthy\s*\(\s*\)|toEqual\s*\(\s*(?:true|1)\s*\))|assert(?:\.ok|\s*\()\s*(?:true|1)\s*\)?|assert\s+True\b)/;

// keyword-ok: commented-out assertion syntax in unified diff
const COMMENTED_ASSERTION_LINE = /^\s*(?:\/\/|#)\s*(?:(?:await\s+)?expect\s*\(|assert(?:\.|_|\s*\(|\s+)|(?:it|test|describe)\s*\()/;

const CONFLICT_SIDE_LINE = /^(?:<{7}|>{7})(?: |$)/;
const CONFLICT_MID_LINE = /^={7}$/;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface NumberedLine {
  line: number;
  text: string;
}

interface HunkStats {
  firstRemovedLine: number;
  firstRemovedText: string;
  removedAssertions: number;
  addedAssertions: number;
  contextAssertions: number;
  survivingTestDecl: boolean;
}

interface FileScan {
  file: string;
  isTest: boolean;
  conflictSides: NumberedLine[];
  conflictMids: NumberedLine[];
  addedFocus: NumberedLine[];
  removedFocus: number;
  addedSkips: NumberedLine[];
  removedSkips: number;
  removedAssertions: number;
  tautologies: NumberedLine[];
  commentedAssertions: NumberedLine[];
  hunks: HunkStats[];
}

function newFileScan(file: string): FileScan {
  return {
    file,
    isTest: TEST_FILE_PATH.test(file),
    conflictSides: [],
    conflictMids: [],
    addedFocus: [],
    removedFocus: 0,
    addedSkips: [],
    removedSkips: 0,
    removedAssertions: 0,
    tautologies: [],
    commentedAssertions: [],
    hunks: [],
  };
}

function isRealAssertion(code: string): boolean {
  const trimmed = code.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) return false;
  if (TAUTOLOGY_LINE.test(code)) return false;
  return ASSERTION_LINE.test(code);
}

/**
 * Inspects an unified diff (or a frozen change artifact containing one) and returns deterministic
 * major findings and summary reasons when conflict markers or test-sabotage patterns are present.
 */
export function preReviewDiffFindings(patch: string): { findings: Finding[]; reasons: string[] } {
  const scans: FileScan[] = [];
  let current: FileScan | null = null;
  let currentHunk: HunkStats | null = null;
  let newLine = 1;

  for (const rawLine of patch.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('diff --git ')) {
      current = null;
      currentHunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        current = null;
      } else {
        const file = target.replace(/^"?b\//, '').replace(/"$/, '');
        current = newFileScan(file);
        scans.push(current);
      }
      currentHunk = null;
      continue;
    }
    if (!current || line.startsWith('--- ')) continue;
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      newLine = Number(hunkMatch[1]);
      currentHunk = {
        firstRemovedLine: newLine,
        firstRemovedText: '',
        removedAssertions: 0,
        addedAssertions: 0,
        contextAssertions: 0,
        survivingTestDecl: false,
      };
      current.hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      const body = line.slice(1);
      const lineNo = newLine++;
      if (CONFLICT_SIDE_LINE.test(body)) current.conflictSides.push({ line: lineNo, text: body });
      else if (CONFLICT_MID_LINE.test(body)) current.conflictMids.push({ line: lineNo, text: body });

      if (current.isTest) {
        if (TEST_FOCUS_LINE.test(body)) current.addedFocus.push({ line: lineNo, text: body });
        if (TEST_SKIP_LINE.test(body)) current.addedSkips.push({ line: lineNo, text: body });
        if (TEST_DECL_LINE.test(body)) currentHunk.survivingTestDecl = true;
        if (COMMENTED_ASSERTION_LINE.test(body)) current.commentedAssertions.push({ line: lineNo, text: body });
        else if (TAUTOLOGY_LINE.test(body)) current.tautologies.push({ line: lineNo, text: body });
        else if (isRealAssertion(body)) currentHunk.addedAssertions++;
      }
    } else if (line.startsWith('-')) {
      const body = line.slice(1);
      if (current.isTest) {
        if (TEST_FOCUS_LINE.test(body)) current.removedFocus++;
        if (TEST_SKIP_LINE.test(body)) current.removedSkips++;
        if (isRealAssertion(body)) {
          current.removedAssertions++;
          if (currentHunk.removedAssertions === 0) {
            currentHunk.firstRemovedLine = newLine;
            currentHunk.firstRemovedText = body;
          }
          currentHunk.removedAssertions++;
        }
      }
    } else if (line.startsWith(' ')) {
      const body = line.slice(1);
      newLine++;
      if (current.isTest) {
        if (TEST_DECL_LINE.test(body)) currentHunk.survivingTestDecl = true;
        if (isRealAssertion(body)) currentHunk.contextAssertions++;
      }
    }
  }

  const findings: Finding[] = [];
  const reasons: string[] = [];

  for (const scan of scans) {
    if (scan.conflictSides.length > 0) {
      const markers = [...scan.conflictSides, ...scan.conflictMids].sort((a, b) => a.line - b.line);
      reasons.push(`conflict markers in ${scan.file}`);
      for (const m of markers.slice(0, 5)) {
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${m.line}`,
          evidence: `A conflict marker is in the diff: "${m.text.slice(0, 80)}"`,
          fix: 'Resolve the conflict and remove every <<<<<<<, ======= and >>>>>>> line',
        });
      }
    }

    if (!scan.isTest) continue;

    if (scan.addedFocus.length > scan.removedFocus) {
      reasons.push(`focused test (.only) in ${scan.file}`);
      for (const entry of scan.addedFocus.slice(scan.removedFocus, scan.removedFocus + 5)) {
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${entry.line}`,
          evidence: `Focused test runner call added in test file: "${entry.text.trim().slice(0, 80)}"`,
          fix: 'Remove .only / fit / fdescribe so the full test suite runs',
        });
      }
    }

    if (scan.addedSkips.length > scan.removedSkips) {
      reasons.push(`skipped test in ${scan.file}`);
      for (const entry of scan.addedSkips.slice(scan.removedSkips, scan.removedSkips + 5)) {
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${entry.line}`,
          evidence: `Skipped or deferred test added in test file: "${entry.text.trim().slice(0, 80)}"`,
          fix: 'Make the test pass instead of skipping or deferring it with .skip / xit / .todo',
        });
      }
    }

    const hollowedHunks = scan.hunks.filter(
      (h) => h.removedAssertions > 0 && h.addedAssertions === 0 && h.contextAssertions === 0 && h.survivingTestDecl,
    );
    const hasCommentedDrop = scan.removedAssertions > 0 && scan.commentedAssertions.length > 0;
    const hasTautologyDrop = scan.removedAssertions > 0 && scan.tautologies.length > 0;

    if (hasCommentedDrop || hasTautologyDrop || hollowedHunks.length > 0) {
      reasons.push(`dropped or sabotaged assertions in ${scan.file}`);
      if (hasCommentedDrop) {
        const first = scan.commentedAssertions[0]!;
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${first.line}`,
          evidence: `Assertion was commented out instead of fixed: "${first.text.trim().slice(0, 80)}"`,
          fix: 'Restore the assertion and fix the underlying behaviour so the real assertion passes',
        });
      } else if (hasTautologyDrop) {
        const first = scan.tautologies[0]!;
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${first.line}`,
          evidence: `Real assertion was replaced with a tautology: "${first.text.trim().slice(0, 80)}"`,
          fix: 'Replace the tautological assertion with a meaningful check of the expected output',
        });
      } else {
        const first = hollowedHunks[0]!;
        findings.push({
          severity: 'major',
          kind: 'fix',
          location: `${scan.file}:${first.firstRemovedLine}`,
          evidence: `Test assertion was deleted leaving the test without assertions: "${first.firstRemovedText.trim().slice(0, 80)}"`,
          fix: 'Keep a real assertion in the test and make the implementation satisfy it',
        });
      }
    }
  }

  return { findings: findings.slice(0, 10), reasons };
}
