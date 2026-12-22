/**
 * Finds word lists in server code: a regex literal, or a `new RegExp(...)` built from strings or a `.join('|')`, with
 * four or more alternatives that hold a word; and an array of six or more lowercase words that is not an `as const`
 * enum (a list of identifiers is written `as const`, or marked). A word list
 * over prose a person or model wrote decides meaning by keywords, which AGENTS.md ("Universal mechanisms, not cases")
 * forbids; the model returns a structured field instead. Machine text (CLI output, commands, file names) and fail-closed
 * backstops are the exceptions, marked `// keyword-ok: <why>` on the regex's line or the line above.
 * A heuristic on purpose (no TypeScript AST), like ../../ui/scripts/i18nScan.ts. Used by keywordGuard.test.ts.
 */
export interface KeywordFinding {
  line: number;
  /** The regex as written, between its slashes. */
  body: string;
}

/** Code just before a `/` that makes it the start of a regex literal rather than a division. */
const REGEX_START = /(?:[=(,:[!&|?{};]|\breturn)\s*$|^\s*$/;
/** At least this many alternatives with a word make a word list. */
const WORD_LIST = 4;
const MARK = /\/\/\s*keyword-ok:\s*\S/;

/** How many of the regex's alternatives hold a word of three or more letters. */
export function wordAlternatives(body: string): number {
  const plain = body
    .replace(/\\[pPu]\{[^}]*\}/g, ' ')
    .replace(/\\./g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\(\?(?:[:=!]|<[=!])/g, '(')
    .replace(/\{\d+(?:,\d*)?\}/g, ' ');
  return plain.split('|').filter((alternative) => /\p{L}{3,}/u.test(alternative)).length;
}

/** The regex literals of a source file, skipping strings, templates and comments. */
function regexLiterals(source: string): KeywordFinding[] {
  const found: KeywordFinding[] = [];
  let i = 0;
  let line = 1;
  const skipTo = (end: number) => {
    for (let k = i; k < end && k < source.length; k++) if (source[k] === '\n') line++;
    i = end;
  };
  while (i < source.length) {
    const c = source[i]!;
    if (c === '\n') { line++; i++; continue; }
    if (c === '/' && source[i + 1] === '/') { const end = source.indexOf('\n', i); i = end < 0 ? source.length : end; continue; }
    if (c === '/' && source[i + 1] === '*') { const end = source.indexOf('*/', i + 2); skipTo(end < 0 ? source.length : end + 2); continue; }
    if (c === "'" || c === '"' || c === '`') {
      let k = i + 1;
      while (k < source.length && source[k] !== c) k += source[k] === '\\' ? 2 : 1;
      skipTo(k + 1);
      continue;
    }
    if (c === '/' && REGEX_START.test(source.slice(source.lastIndexOf('\n', i - 1) + 1, i))) {
      let k = i + 1;
      let inClass = false;
      while (k < source.length && source[k] !== '\n') {
        const d = source[k];
        if (d === '\\') { k += 2; continue; }
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        k++;
      }
      if (source[k] === '/') {
        found.push({ line, body: source.slice(i + 1, k) });
        i = k + 1;
        continue;
      }
    }
    i++;
  }
  return found;
}

/**
 * The `new RegExp(...)` calls whose pattern is a word list: string or template text with enough word alternatives, or
 * an array joined with '|'. Built from a variable alone, the call is not judged (its source is the variable's).
 */
function constructedRegexes(source: string): KeywordFinding[] {
  const found: KeywordFinding[] = [];
  for (const call of source.matchAll(/\bnew RegExp\(/g)) {
    const start = call.index + call[0].length;
    let depth = 1, k = start, quote = '';
    for (; k < source.length && depth > 0; k++) {
      const c = source[k]!;
      if (quote) { if (c === '\\') k++; else if (c === quote) quote = ''; continue; }
      if (c === "'" || c === '"' || c === '`') quote = c;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    const args = source.slice(start, k - 1);
    const line = source.slice(0, call.index).split('\n').length;
    if (/^\s*\/\//.test(source.slice(source.lastIndexOf('\n', call.index) + 1, call.index))) continue;
    const text = [...args.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '').join('|');
    if (/\.join\(\s*['"`]\|['"`]\s*\)/.test(args) || wordAlternatives(text) >= WORD_LIST) found.push({ line, body: args.replace(/\s+/g, ' ').trim() });
  }
  return found;
}

/** A word as a word list holds one: lowercase letters, a hyphen, a space or an apostrophe, in any language. */
const LIST_WORD = /^[\p{Ll}][\p{Ll}\- ']{2,}$/u;
/** At least this many strings, most of them words, make an array a word list. */
const WORD_ARRAY = 6;

/** Arrays of words (a Set's too), the way a list of terms to look for in prose is written; an `as const` enum is not one. */
function wordArrays(source: string): KeywordFinding[] {
  const found: KeywordFinding[] = [];
  for (const match of source.matchAll(/\[\s*((?:'[^'\n]*'|"[^"\n]*")(?:\s*,\s*(?:'[^'\n]*'|"[^"\n]*"))*)\s*,?\s*\](\s*as const)?/g)) {
    if (match[2]) continue;
    const items = [...match[1]!.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)].map((item) => item[1] ?? item[2] ?? '');
    if (items.length < WORD_ARRAY || items.filter((item) => LIST_WORD.test(item)).length / items.length < 0.8) continue;
    const before = source.slice(source.lastIndexOf('\n', match.index) + 1, match.index);
    if (/^\s*(?:\/\/|\*)/.test(before)) continue;
    found.push({ line: source.slice(0, match.index).split('\n').length, body: `[${items.join(', ')}]` });
  }
  return found;
}

/** The unmarked word lists of a source file. */
export function scanKeywords(source: string): KeywordFinding[] {
  const lines = source.split('\n');
  const marked = (line: number) => MARK.test(lines[line - 1] ?? '') || MARK.test(lines[line - 2] ?? '');
  return [...regexLiterals(source).filter((found) => wordAlternatives(found.body) >= WORD_LIST), ...constructedRegexes(source), ...wordArrays(source)]
    .filter((found) => !marked(found.line));
}
