/**
 * The second source for a work item's weight (spine Part C1): beside what the lead declared, what
 * the change itself shows. A change under a sensitive path, or one whose added lines make an
 * external effect (a network call, a payment, a data deletion or reset), is risky whatever the
 * declared weight says; the stricter of the two is the item's weight, and nothing here ever lowers it.
 * Tests are left out: a test that calls a service does so against a fake.
 */
import { SENSITIVE_PATHS_DEFAULT, sensitivePath } from '../workItems.ts';

export interface RiskSignal { by: 'sensitive_path' | 'external_effect'; detail: string }

/** What an added line does that reaches beyond the code, in the words a person reads in the raise. */
const EFFECTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bfetch\(\s*['"`]https?:\/\/|\baxios\.(?:get|post|put|patch|delete|request)\b|\bHttp::(?:get|post|put|patch|delete|send)\b|\bcurl_exec\(|\brequests\.(?:get|post|put|patch|delete)\(|\bnew\s+GuzzleHttp\b/, 'a network call'],
  [/\b(?:stripe|paypal|braintree|adyen|mollie|barion)\b/i, 'a payment'],
  [/\b(?:DROP\s+(?:TABLE|DATABASE)|TRUNCATE(?:\s+TABLE)?)\b|migrate:fresh|db:wipe|->truncate\(\)|Schema::drop/i, 'a data deletion or reset'],
];

const TEST_PATH = /(^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|Test\.php$/;

// keyword-ok: test assertion syntax in git diff
const REMOVED_ASSERTION = /\b(?:expect(?:\.[A-Za-z_]\w*)*|assert(?:_[a-z0-9_]+|[A-Z]\w*|\.[A-Za-z_]\w*)*)\s*\(|\bassert(?:_eq|_ne|_matches)?!\s*\(|\bassert\s+[^\s(;]|(?:->|\.)(?:assert\w*|toBe\w*|toEqual|toStrictEqual|toMatch\w*|toThrow\w*|toHave\w*|should)\s*\(/;

const TRUNCATED_SUFFIX = /\n\[diff truncated\]\n?$/;

/** Project sensitive-path patterns with fallback to the default list. */
export function sensitivePatterns(sensitivePaths?: unknown): readonly string[] {
  return Array.isArray(sensitivePaths) ? sensitivePaths.filter((p): p is string => typeof p === 'string') : SENSITIVE_PATHS_DEFAULT;
}

/** The first signal the change gives: a sensitive path first, then the first external effect an added product line makes. */
export function riskSignal(input: { files: readonly string[]; patch: string; sensitive: readonly string[] }): RiskSignal | null {
  const sensitive = input.files.find((file) => sensitivePath(file, input.sensitive));
  if (sensitive) return { by: 'sensitive_path', detail: sensitive };
  let file = '';
  for (const line of input.patch.split('\n')) {
    if (line.startsWith('+++ ')) { file = line.replace(/^\+\+\+ (?:b\/)?/, '').trim(); continue; }
    if (!line.startsWith('+') || TEST_PATH.test(file)) continue;
    const effect = EFFECTS.find(([pattern]) => pattern.test(line.slice(1)));
    if (effect) return { by: 'external_effect', detail: `${file}: ${effect[1]}` };
  }
  return null;
}

function blockPath(lines: readonly string[]): string {
  let minusPath = '';
  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target !== '/dev/null') return target.replace(/^"?b\//, '').replace(/"$/, '');
    } else if (line.startsWith('--- ')) {
      const source = line.slice(4).trim();
      if (source !== '/dev/null') minusPath = source.replace(/^"?a\//, '').replace(/"$/, '');
    }
  }
  if (minusPath) return minusPath;
  return /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '')?.[2] ?? '';
}

function blockRiskTier(block: string, sensitive: readonly string[]): 0 | 1 | 2 | 3 {
  const lines = block.split('\n');
  const file = blockPath(lines);
  if (file && sensitivePath(file, sensitive)) return 0;
  const isTest = TEST_PATH.test(file);
  for (const line of lines) {
    if (!isTest && line.startsWith('+') && !line.startsWith('+++ ')) {
      if (EFFECTS.some(([pattern]) => pattern.test(line.slice(1)))) return 1;
    } else if (isTest && line.startsWith('-') && !line.startsWith('--- ')) {
      if (REMOVED_ASSERTION.test(line.slice(1))) return 2;
    }
  }
  return 3;
}

interface DiffParts { preamble: string; blocks: string[]; trailer: string }

/** The `diff --git` file blocks by risk tier, with what stands before and after them; null when there are none. */
function diffParts(content: string, sensitive: readonly string[]): DiffParts | null {
  const trailerMatch = TRUNCATED_SUFFIX.exec(content);
  const body = trailerMatch ? content.slice(0, trailerMatch.index) : content;
  const starts = [...body.matchAll(/^diff --git /gm)].map((m) => m.index!);
  if (!starts.length) return null;
  const blocks = starts.map((start, i) => {
    const raw = body.slice(start, i + 1 < starts.length ? starts[i + 1]! : body.length);
    const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    return { text, tier: blockRiskTier(text, sensitive) };
  });
  blocks.sort((a, b) => a.tier - b.tier);
  return { preamble: body.slice(0, starts[0]!), blocks: blocks.map((b) => b.text), trailer: `${body.endsWith('\n') ? '\n' : ''}${trailerMatch?.[0] ?? ''}` };
}

/**
 * Reorders `diff --git` file blocks deterministically by risk tier for attention priming and truncation safety:
 * 0 = sensitivePath, 1 = external effect in added product lines, 2 = removed/weakened test assertion, 3 = other.
 * Preserves any leading `diff --stat` preamble, intra-tier relative order, and trailing `[diff truncated]` marker.
 */
export function orderDiffByRisk(content: string, sensitive: readonly string[] = SENSITIVE_PATHS_DEFAULT): string {
  const parts = diffParts(content, sensitive);
  if (!parts || parts.blocks.length < 2) return content;
  return `${parts.preamble}${parts.blocks.join('\n')}${parts.trailer}`;
}

/** About 40,000 tokens: a reviewer needs most of its context for reading, running and answering. */
export const REVIEW_DIFF_CHARS = 120_000;

/** The first lines that fit, and how many more there are. */
function firstLines(lines: readonly string[], max: number): string[] {
  let size = 0;
  const cut = lines.findIndex((line) => (size += line.length + 1) > max);
  return cut < 0 ? [...lines] : [...lines.slice(0, cut), `… and ${lines.length - cut} more`];
}

/**
 * A change that fits the prompt: whole files, riskiest first, and the names of those left out, which the reviewer
 * reads itself. The file list, the files and the names left out share the room.
 */
export function fitDiff(content: string, sensitive: readonly string[] = SENSITIVE_PATHS_DEFAULT, max = REVIEW_DIFF_CHARS): { content: string; omitted: string[] } {
  const parts = content.length > max ? diffParts(content, sensitive) : null;
  if (!parts) return { content, omitted: [] };
  const shown: string[] = [];
  const omitted: string[] = [];
  // A file list of thousands of files keeps its beginning and its totals.
  const list = parts.preamble.trimEnd().split('\n');
  const preamble = parts.preamble.length <= max / 4 ? parts.preamble : `${[...firstLines(list.slice(0, -1), max / 4), list.at(-1)].join('\n')}\n\n`;
  let left = max * 3 / 4 - preamble.length;
  for (const block of parts.blocks) {
    if (block.length < left) { shown.push(block); left -= block.length + 1; continue; }
    const lines = block.split('\n');
    const count = (sign: string): number => lines.filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3))).length;
    omitted.push(`${blockPath(lines)} (+${count('+')} -${count('-')})`);
  }
  return { content: `${preamble}${shown.join('\n')}${parts.trailer}`, omitted: firstLines(omitted, max / 4) };
}
