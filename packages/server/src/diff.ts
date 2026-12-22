/**
 * Line diff for Knowledge Base revisions (CONTENTTRAIL-AUDIT.md item 11: ContentTrail showed only
 * the current revision). Longest common subsequence over lines, folded into hunks with context.
 */

export interface DiffLine {
  op: ' ' | '+' | '-';
  text: string;
  /** 1-based line numbers in the old and new text; null when the line is absent there. */
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface LineDiff {
  added: number;
  removed: number;
  hunks: DiffHunk[];
  /** True when the texts were too large to diff line by line. */
  truncated: boolean;
}

const MAX_CELLS = 4_000_000;

export function lineDiff(before: string, after: string, context = 3): LineDiff {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  if (a.length * b.length > MAX_CELLS) {
    return {
      added: b.length,
      removed: a.length,
      truncated: true,
      hunks: [{
        oldStart: 1,
        newStart: 1,
        lines: [
          ...a.map((text, i): DiffLine => ({ op: '-', text, oldLine: i + 1, newLine: null })),
          ...b.map((text, i): DiffLine => ({ op: '+', text, oldLine: null, newLine: i + 1 })),
        ],
      }],
    };
  }
  // lcs[i][j] = length of the LCS of a[i..] and b[j..], stored row-major in one array.
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ op: ' ', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) {
      // On a tie the removal comes first, as in unified diffs.
      lines.push({ op: '-', text: a[i]!, oldLine: i + 1, newLine: null });
      i++;
    } else {
      lines.push({ op: '+', text: b[j]!, oldLine: null, newLine: j + 1 });
      j++;
    }
  }
  return {
    added: lines.filter((l) => l.op === '+').length,
    removed: lines.filter((l) => l.op === '-').length,
    truncated: false,
    hunks: fold(lines, context),
  };
}

function fold(lines: DiffLine[], context: number): DiffHunk[] {
  const changed = lines.map((l, idx) => (l.op === ' ' ? -1 : idx)).filter((idx) => idx >= 0);
  if (!changed.length) return [];
  const hunks: DiffHunk[] = [];
  let start = Math.max(0, changed[0]! - context);
  let end = Math.min(lines.length - 1, changed[0]! + context);
  const flush = () => {
    const slice = lines.slice(start, end + 1);
    hunks.push({
      oldStart: slice.find((l) => l.oldLine !== null)?.oldLine ?? 0,
      newStart: slice.find((l) => l.newLine !== null)?.newLine ?? 0,
      lines: slice,
    });
  };
  for (const idx of changed.slice(1)) {
    if (idx - context <= end + 1) {
      end = Math.min(lines.length - 1, idx + context);
    } else {
      flush();
      start = Math.max(0, idx - context);
      end = Math.min(lines.length - 1, idx + context);
    }
  }
  flush();
  return hunks;
}

/** The diff as unified-diff text (hunk headers, then lines starting with space, - or +). */
export function formatUnified(diff: LineDiff): string {
  return diff.hunks.map((h) => [`@@ -${h.oldStart} +${h.newStart} @@`, ...h.lines.map((l) => `${l.op}${l.text}`)].join('\n')).join('\n');
}
