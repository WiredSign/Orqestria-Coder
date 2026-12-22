/**
 * Finds user-facing text that bypasses @orqestria/i18n: prose-like string literals in UI code and
 * untagged text or attributes in static HTML. A heuristic on purpose (no TypeScript AST): it flags
 * sentences, capitalised words and counted nouns, and leaves CSS classes, selectors, icon names,
 * paths and identifiers alone. A line that must stay literal carries `// i18n-ignore`.
 * Used by test/i18nGuard.test.ts and, for a few files, by scripts/i18nScanCli.ts.
 */
export interface Finding {
  line: number;
  text: string;
}

/** Product and tool names: the same in every language. */
const NAMES = new Set(['Orqestria', 'Claude', 'Claude Code', 'Codex', 'Codex CLI', 'Antigravity', 'Sentry', 'GitHub', 'Git', 'Node', 'Node.js', 'Quill', 'Markdown', 'MCP', 'Vite', 'Playwright', 'ContentTrail']);

/** Code just before a literal that makes it a class, selector, event, key name or attribute name. */
const TECHNICAL_CONTEXT = [
  /\bclass(Name)?\s*(:|\+?=)\s*$/,
  /\bclassList\.\w+\([^)]*$/,
  /\b(querySelector(All)?|getElementById|closest|matches|getAttribute|setAttribute|removeAttribute|hasAttribute|toggleAttribute|addEventListener|removeEventListener|createElement|getPropertyValue|setProperty)\(\s*$/,
  /\b(key|code)\s*[!=]==?\s*$/,
  /\bconsole\.\w+\(.*$/,
  /\bmatchMedia\(\s*$/,
];

const PLACEHOLDER = '\u0000';

function isPlainWord(word: string): boolean {
  return /^[“"„(]?[A-Za-zÀ-ž]{3,}[’']?[a-zà-ž]*[.,;:!?…)”"]*$/.test(word);
}

/** True when a literal reads like text a person sees. */
export function isProse(raw: string): boolean {
  const text = raw.replaceAll(PLACEHOLDER, '0').trim();
  if (!/[A-Za-zÀ-ž]{2,}/.test(text) || NAMES.has(text)) return false;
  const words = text.split(/\s+/);
  if (words.length === 1) return /^[A-Z][a-zà-ž]+[.…!?:]*$/.test(words[0]!) || /^[A-Za-z][a-z]+[.…!?]$/.test(words[0]!);
  return words.some(isPlainWord);
}

interface Literal {
  text: string;
  line: number;
  start: number;
}

/** Every string and template literal in a TypeScript source; template expressions become PLACEHOLDER. */
function literals(source: string): Literal[] {
  const found: Literal[] = [];
  type Frame = { kind: 'template'; text: string; line: number; start: number } | { kind: 'code'; depth: number };
  const stack: Frame[] = [];
  let line = 1;
  let lastSignificant = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const top = stack[stack.length - 1];
    if (top?.kind === 'template') {
      if (ch === '\\') {
        top.text += source[i + 1] ?? '';
        i++;
      } else if (ch === '`') {
        stack.pop();
        found.push({ text: top.text, line: top.line, start: top.start });
        lastSignificant = '`';
      } else if (ch === '$' && source[i + 1] === '{') {
        top.text += PLACEHOLDER;
        stack.push({ kind: 'code', depth: 0 });
        i++;
      } else {
        if (ch === '\n') line++;
        top.text += ch;
      }
      continue;
    }
    if (ch === '\n') {
      line++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      i--;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (let j = i; j < stop; j++) if (source[j] === '\n') line++;
      i = stop - 1;
      continue;
    }
    if (ch === '/' && (lastSignificant === '' || '(,=:[!&|?{};'.includes(lastSignificant))) {
      // A regular expression literal: skip it so its quotes are not read as strings.
      let inClass = false;
      for (i++; i < source.length && source[i] !== '\n'; i++) {
        if (source[i] === '\\') i++;
        else if (source[i] === '[') inClass = true;
        else if (source[i] === ']') inClass = false;
        else if (source[i] === '/' && !inClass) break;
      }
      lastSignificant = '/';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      let text = '';
      for (i++; i < source.length && source[i] !== ch && source[i] !== '\n'; i++) {
        if (source[i] === '\\') {
          text += source[i + 1] ?? '';
          i++;
        } else text += source[i];
      }
      found.push({ text, line, start });
      lastSignificant = ch;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template', text: '', line, start: i });
      continue;
    }
    if (top?.kind === 'code') {
      if (ch === '{') top.depth++;
      else if (ch === '}') {
        if (top.depth === 0) {
          stack.pop();
          continue;
        }
        top.depth--;
      }
    }
    if (!/\s/.test(ch)) lastSignificant = ch;
  }
  return found;
}

export function scanSource(source: string): Finding[] {
  const lines = source.split('\n');
  const skipLine = (n: number) => {
    const text = lines[n - 1] ?? '';
    return text.includes('i18n-ignore') || /^\s*(import|export)\b.*\bfrom\s+['"]/.test(text) || /^\s*import\s+['"]/.test(text);
  };
  return literals(source)
    .filter((lit) => {
      if (skipLine(lit.line) || !isProse(lit.text)) return false;
      const lineStart = source.lastIndexOf('\n', lit.start - 1) + 1;
      const before = source.slice(lineStart, lit.start);
      return !TECHNICAL_CONTEXT.some((re) => re.test(before));
    })
    .map((lit) => ({ line: lit.line, text: lit.text.replaceAll(PLACEHOLDER, '${…}') }));
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TAGGED_ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt'];

/** Text and labelling attributes in static HTML that carry no data-i18n key. */
export function scanHtml(html: string): Finding[] {
  // Blank out scripts, styles and comments, keeping line numbers.
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const source = html.replace(/<(script|style)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, blank);
  const findings: Finding[] = [];
  const lineAt = (index: number) => source.slice(0, index).split('\n').length;
  const stack: string[] = [];
  const tag = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>/g;
  let last = 0;
  for (let match = tag.exec(source); match; match = tag.exec(source)) {
    const text = source.slice(last, match.index).replace(/\s+/g, ' ').trim();
    if (text && isProse(text) && !/\bdata-i18n="/.test(stack[stack.length - 1] ?? '')) findings.push({ line: lineAt(last + (source.slice(last).search(/\S/))), text });
    last = tag.lastIndex;
    const [, closing, name, attrs] = match;
    if (closing) {
      stack.pop();
      continue;
    }
    for (const attribute of TAGGED_ATTRIBUTES) {
      const value = new RegExp(`\\s${attribute}="([^"]*)"`).exec(attrs!)?.[1];
      if (value && isProse(value) && !attrs!.includes(`data-i18n-${attribute}=`)) findings.push({ line: lineAt(match.index), text: `${attribute}="${value}"` });
    }
    if (!VOID.has(name!.toLowerCase()) && !attrs!.trim().endsWith('/')) stack.push(attrs!);
  }
  return findings;
}
